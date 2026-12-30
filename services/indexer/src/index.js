// Change data capture: Postgres logical replication slot -> OpenSearch.
//
// Each round peeks at the slot, indexes what changed, and only then advances the slot. A crash
// anywhere in between replays the same changes, and re-indexing is idempotent, so none are lost.
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@opensearch-project/opensearch';
import pg from 'pg';
import { PgoutputPlugin } from 'pg-logical-replication';
import { createPool, env, logger, startService } from '@tm/shared';
import { EVENTS_INDEX, eventsIndexBody } from '@tm/shared/search';

const SLOT = 'search_indexer';
const PUBLICATION = 'search_publication';
const LEADER_LOCK = 7001;
const POLL_MS = 500;
const BATCH = 500;

const db = createPool();
const opensearch = new Client({ node: env('OPENSEARCH_URL'), requestTimeout: 30_000 });
let stopping = false;

/** Copy the current state of these events to OpenSearch, removing the ones that no longer exist. */
async function indexEvents(ids) {
  for (let i = 0; i < ids.length; i += BATCH) {
    const batch = ids.slice(i, i + BATCH);
    const { rows } = await db.query(
      `SELECT e.id, e.name, e.description, e.type, e.starts_at AS "startsAt", e.banner_image AS "bannerImage",
              v.id AS "venueId", v.name AS "venueName", v.city, p.id AS "performerId", p.name AS "performerName",
              now() AS "indexedAt"
       FROM events e JOIN venues v ON v.id = e.venue_id JOIN performers p ON p.id = e.performer_id
       WHERE e.id = ANY($1::uuid[])`, [batch]);
    const found = new Map(rows.map(({ id, ...doc }) => [id, doc]));
    const { body } = await opensearch.bulk({
      index: EVENTS_INDEX,
      body: batch.flatMap((id) => (found.has(id) ? [{ index: { _id: id } }, found.get(id)] : [{ delete: { _id: id } }])),
    });
    const failed = body.items.map((item) => item.index ?? item.delete).find((result) => result.error);
    if (failed) throw new Error(`indexing failed: ${JSON.stringify(failed.error)}`);
  }
}

/** Create the slot and the index if needed. A full copy runs until one has completed for this slot and index. */
async function prepare(leader) {
  // A slot that fell too far behind is invalidated by Postgres and has to be rebuilt.
  await leader.query("SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = $1 AND wal_status = 'lost'", [SLOT]);
  const { rowCount: hasSlot } = await leader.query('SELECT 1 FROM pg_replication_slots WHERE slot_name = $1', [SLOT]);

  const { body: hasIndex } = await opensearch.indices.exists({ index: EVENTS_INDEX });
  if (!hasIndex) await opensearch.indices.create({ index: EVENTS_INDEX, body: eventsIndexBody });
  if (!hasSlot) {
    // In this order, a failure at any point still leads to a full copy on the next attempt.
    await opensearch.indices.putMapping({ index: EVENTS_INDEX, body: { _meta: { copied: false } } });
    await leader.query("SELECT pg_create_logical_replication_slot($1, 'pgoutput')", [SLOT]);
  }
  const { body: mapping } = await opensearch.indices.getMapping({ index: EVENTS_INDEX });
  if (mapping[EVENTS_INDEX].mappings._meta?.copied) return;

  // The slot already exists, so changes made during the copy are replayed afterwards.
  const { rows: [{ now }] } = await db.query('SELECT now()');
  let after = '00000000-0000-0000-0000-000000000000';
  let total = 0;
  for (;;) {
    const { rows } = await db.query('SELECT id FROM events WHERE id > $1 ORDER BY id LIMIT $2', [after, BATCH]);
    if (!rows.length) break;
    await indexEvents(rows.map((row) => row.id));
    total += rows.length;
    after = rows.at(-1).id;
  }
  await opensearch.indices.refresh({ index: EVENTS_INDEX });
  await opensearch.deleteByQuery({ index: EVENTS_INDEX, body: { query: { range: { indexedAt: { lt: now } } } } });
  await opensearch.indices.putMapping({ index: EVENTS_INDEX, body: { _meta: { copied: true } } });
  logger.info({ total }, 'full copy finished');
}

/** Which events does this batch of changes affect? */
async function affectedEvents(changes) {
  const plugin = new PgoutputPlugin({ protoVersion: 1, publicationNames: [PUBLICATION] });
  const ids = { events: new Set(), venues: new Set(), performers: new Set() };
  for (const { data } of changes) {
    const message = plugin.parse(data);
    if (!['insert', 'update', 'delete'].includes(message.tag)) continue;
    ids[message.relation.name]?.add((message.new ?? message.key ?? message.old).id);
  }
  if (ids.venues.size || ids.performers.size) {
    const { rows } = await db.query('SELECT id FROM events WHERE venue_id = ANY($1::uuid[]) OR performer_id = ANY($2::uuid[])',
      [[...ids.venues], [...ids.performers]]);
    rows.forEach((row) => ids.events.add(row.id));
  }
  return [...ids.events];
}

async function sync(leader) {
  const { rows: [{ lsn: head }] } = await leader.query('SELECT pg_current_wal_flush_lsn() AS lsn');
  const { rows: changes } = await leader.query(
    "SELECT lsn, data FROM pg_logical_slot_peek_binary_changes($1, NULL, $2, 'proto_version', '1', 'publication_names', $3)",
    [SLOT, BATCH, PUBLICATION]);
  if (changes.length) {
    const ids = await affectedEvents(changes);
    await indexEvents(ids);
    logger.info({ changes: changes.length, events: ids.length }, 'indexed changes');
  }
  // With no changes, still move past unrelated writes so Postgres can recycle its WAL.
  await leader.query('SELECT pg_replication_slot_advance($1, $2)', [SLOT, changes.at(-1)?.lsn ?? head]);
  return changes.length;
}

/** Replicas are safe to run: the one holding the advisory lock works, the others stand by. */
async function lead() {
  const leader = new pg.Client({ connectionString: env('DATABASE_URL') });
  const lost = new Promise((_, reject) => { leader.on('error', reject); });
  lost.catch(() => {});
  try {
    await leader.connect();
    const { rows: [{ locked }] } = await leader.query('SELECT pg_try_advisory_lock($1) AS locked', [LEADER_LOCK]);
    if (!locked) return await sleep(5000);
    await prepare(leader);
    logger.info('streaming changes');
    while (!stopping) if (!(await sync(leader))) await Promise.race([sleep(POLL_MS), lost]);
  } finally {
    await leader.end().catch(() => {});
  }
}

startService({
  name: 'indexer',
  routes() {},
  async onShutdown() {
    stopping = true;
    await running;
    await db.end();
  },
});

const running = (async () => {
  while (!stopping) {
    try {
      await lead();
    } catch (err) {
      logger.error({ err }, 'indexing interrupted, retrying');
      await sleep(3000);
    }
  }
})();

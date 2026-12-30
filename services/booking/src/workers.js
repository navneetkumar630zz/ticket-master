import { hostname } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRedis, keys, logger } from '@tm/shared';

const GROUP = 'booking-service';
const BATCH = 10;
const RETRY_AFTER_MS = 30_000;
const MAX_DELIVERIES = 10;
const SWEEP_EVERY_MS = 10_000;

/** Drains the confirmation queue. Replicas share the work through a Redis Streams consumer group. */
export function startConfirmWorker({ redis, confirm }) {
  const stream = keys.confirmStream;
  const consumer = hostname();
  const blocking = createRedis({ commandTimeout: undefined, maxRetriesPerRequest: null }); // XREADGROUP holds its connection
  let stopping = false;

  const remove = (id) => redis.multi().xack(stream, GROUP, id).xdel(stream, id).exec();

  async function handle([id, fields]) {
    if (!fields) return remove(id);
    try {
      await confirm(JSON.parse(fields[1]));
      await remove(id);
    } catch (err) {
      // Left unacknowledged, so it is retried. After too many tries the sweeper takes over.
      logger.error({ err, id }, 'confirmation failed');
      const [entry] = await redis.xpending(stream, GROUP, id, id, 1);
      if (entry?.[3] >= MAX_DELIVERIES) await remove(id);
    }
  }

  async function run() {
    while (!stopping) {
      try {
        await redis.xgroup('CREATE', stream, GROUP, '0', 'MKSTREAM').catch((err) => {
          if (!err.message.includes('BUSYGROUP')) throw err;
        });
        while (!stopping) {
          const [, abandoned] = await redis.xautoclaim(stream, GROUP, consumer, RETRY_AFTER_MS, '0', 'COUNT', BATCH);
          await Promise.all(abandoned.map(handle));
          const fresh = await blocking.xreadgroup('GROUP', GROUP, consumer, 'COUNT', BATCH, 'BLOCK', 2000, 'STREAMS', stream, '>');
          await Promise.all((fresh?.[0][1] ?? []).map(handle));
        }
      } catch (err) {
        if (stopping) return;
        logger.error({ err: err.message }, 'confirmation worker interrupted, retrying');
        await sleep(1000);
      }
    }
  }

  const running = run();
  return {
    async stop() {
      stopping = true;
      await running; // finish the current batch
      blocking.disconnect();
    },
  };
}

/** Regularly closes bookings whose hold has ended. One replica sweeps per round. */
export function startSweeper({ db, redis, settle }) {
  async function sweep() {
    const mine = await redis.set('lock:sweeper', hostname(), 'PX', SWEEP_EVERY_MS - 500, 'NX');
    if (!mine) return;
    const { rows } = await db.query(
      `SELECT * FROM bookings WHERE status IN ('pending', 'refund_pending') AND expires_at < now()
       ORDER BY expires_at LIMIT 200`);
    for (let i = 0; i < rows.length; i += BATCH) {
      await Promise.all(rows.slice(i, i + BATCH).map((booking) => settle(booking).catch((err) => {
        logger.error({ err, bookingId: booking.id }, 'could not settle booking, will retry');
      })));
    }
  }

  let current = Promise.resolve();
  const timer = setInterval(() => {
    current = current.then(sweep).catch((err) => logger.error({ err: err.message }, 'sweep failed'));
  }, SWEEP_EVERY_MS);
  return {
    async stop() {
      clearInterval(timer);
      await current;
    },
  };
}

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import * as t from './helpers.js';

after(t.cleanUp);
const word = () => `zq${randomBytes(6).toString('hex').replace(/\d/g, (d) => 'ghijklmnop'[d])}`;

describe('events and search', { concurrency: true }, () => {
  test('lists events by location and type, page by page', async () => {
    const city = word();
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push((await t.createEvent({ city })).eventId);
    const first = await t.call('GET', `/event/list?location=${city.toUpperCase()}&type=other&limit=2`);
    assert.equal(first.body.length, 2);
    const second = await t.call('GET', `/event/list?location=${city}&type=other&limit=2&cursor=${first.headers.get('x-next-cursor')}`);
    assert.deepEqual([...first.body, ...second.body].map((e) => e.id).sort(), ids.sort());
    assert.equal(second.headers.get('x-next-cursor'), null);
    assert.deepEqual((await t.call('GET', `/event/list?location=${city}&type=concert`)).body, []);
    for (const query of ['type=nope', 'limit=0', 'limit=999', 'cursor=garbage']) {
      assert.equal((await t.call('GET', `/event/list?${query}`)).status, 400, query);
    }
  });

  test('event details include venue, performer and tickets, but not who bought them', async () => {
    const { eventId, venueId, performerId, ticketIds } = await t.createEvent({ seats: 3 });
    const buyer = await t.createUser();
    await t.db.query('UPDATE tickets SET is_available = false, user_id = $2 WHERE id = $1', [ticketIds[0], buyer.id]);
    const res = await t.call('GET', `/event/${eventId}`);
    assert.equal(res.body.venue.id, venueId);
    assert.equal(res.body.performer.id, performerId);
    assert.deepEqual([...res.body.event.ticketIds].sort(), [...ticketIds].sort());
    assert.equal(res.body.tickets.filter((ticket) => ticket.is_available).length, 2);
    assert.ok(!JSON.stringify(res.body).includes(buyer.id));
    assert.equal((await t.call('GET', '/event/00000000-0000-4000-8000-000000000000')).status, 404);
    assert.equal((await t.call('GET', '/event/nope')).status, 400);
  });

  test('database changes reach search: insert, venue change, delete', async () => {
    const [name, city, moved] = [word(), word(), word()];
    const { eventId, venueId } = await t.createEvent({ name, city });
    const find = async (query) => (await t.call('GET', `/event/search?${query}`)).body.map((e) => e.id);
    const found = (query) => t.eventually(async () => (await find(query)).includes(eventId), { what: query });

    await found(`term=${name}&location=${city}&type=other`);
    const typo = name.slice(0, 5) + (name[5] === 'x' ? 'y' : 'x') + name.slice(6);
    assert.deepEqual(await find(`term=${typo}`), [eventId], 'tolerates a typo');
    assert.deepEqual(await find(`term=${name} act hall ${city}`), [eventId], 'words may match in different fields');
    assert.deepEqual(await find(`term=${name} missingword`), []);
    assert.deepEqual(await find(`term=${name}&location=elsewhere`), []);

    await t.db.query('UPDATE venues SET city = $2 WHERE id = $1', [venueId, moved]);
    await found(`term=${name}&location=${moved}`);

    await t.db.query('DELETE FROM tickets WHERE event_id = $1', [eventId]);
    await t.db.query('DELETE FROM events WHERE id = $1', [eventId]);
    await t.eventually(async () => (await find(`term=${name}`)).length === 0, { what: 'deleted event to leave the index' });
  });

  test('the CDN passes on the real client address, not one the client made up', async () => {
    const { eventId } = await t.createEvent();
    const forged = '203.0.113.77';
    await t.call('GET', `/event/${eventId}`, { base: t.CDN, headers: { 'x-forwarded-for': forged } });
    assert.deepEqual(await t.redis.keys(`rl:public:*${forged}*`), []);
  });

  test('the CDN caches event pages and collapses a surge', async () => {
    const { eventId } = await t.createEvent({ seats: 50 });
    const burst = await Promise.all(Array.from({ length: 100 }, () => t.call('GET', `/event/${eventId}`, { base: t.CDN })));
    assert.ok(burst.every((r) => r.status === 200));
    const misses = burst.filter((r) => r.headers.get('x-cache') === 'MISS').length;
    assert.equal(misses, 1, `${misses} requests reached the origin`);
    assert.equal((await t.call('POST', '/booking/reserve', { base: t.CDN, body: {} })).status, 404, 'only /event/ is served');
  });
});

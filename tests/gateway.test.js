import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, describe, test } from 'node:test';
import jwt from 'jsonwebtoken';
import * as t from './helpers.js';

after(t.cleanUp);

describe('gateway, users and waiting room', () => {
  test('register, log in, read profile', async () => {
    const email = `${randomUUID()}@Example.test`;
    const password = 'correct horse';
    const registered = await t.call('POST', '/user/register', { body: { email, password, name: 'Asha' } });
    assert.equal(registered.status, 201);
    assert.equal(registered.body.user.email, email.toLowerCase());
    assert.ok(!JSON.stringify(registered.body).includes('password'));
    assert.equal((await t.call('POST', '/user/register', { body: { email, password, name: 'Asha' } })).status, 409);
    assert.equal((await t.call('POST', '/user/register', { body: { email: 'x', password: 'short', name: '' } })).status, 400);

    const { body: { token, user } } = await t.call('POST', '/user/login', { body: { email, password } });
    assert.deepEqual((await t.call('GET', '/user/me', { token })).body, user);
    assert.equal((await t.call('POST', '/user/login', { body: { email, password: 'wrong' } })).status, 401);
    assert.equal((await t.call('POST', '/user/login', { body: { email: 'nobody@example.test', password } })).status, 401);
    await t.db.query('DELETE FROM users WHERE id = $1', [user.id]);
  });

  test('identity cannot be forged', async () => {
    const { id } = await t.createUser();
    const none = Buffer.from('{"alg":"none"}').toString('base64url') + '.' + Buffer.from(JSON.stringify({ sub: id })).toString('base64url') + '.';
    const attempts = [
      { headers: { 'x-user-id': id } },
      { headers: { 'x-user-id': id, 'x-internal-token': 'guess' } },
      { token: none },
      { token: jwt.sign({}, 'wrong secret', { subject: id }) },
      { token: jwt.sign({}, process.env.JWT_SECRET, { subject: id, expiresIn: -10 }) },
    ];
    for (const attempt of attempts) assert.equal((await t.call('GET', '/user/me', attempt)).status, 401);
    for (const [method, path] of [['POST', '/booking/reserve'], ['PUT', '/booking/confirm'], ['POST', '/queue/join'], ['GET', '/queue/status']]) {
      assert.equal((await t.call(method, path)).status, 401, path);
    }
  });

  test('high-demand events require a turn in the waiting room', async () => {
    const [user, next] = [await t.createUser(), await t.createUser()];
    const { eventId, ticketIds: [ticketId] } = await t.createEvent({ highDemand: true });
    const refused = await t.reserve(user, ticketId);
    assert.deepEqual([refused.status, refused.body.error.code], [403, 'QUEUE_REQUIRED']);
    assert.equal(await t.redis.exists(`lock:ticket:${ticketId}`), 0, 'a refused request holds nothing');

    // Fill the event to capacity with people whose admission lasts another minute.
    const admitted = `room:{${eventId}}:admitted`;
    const capacity = Number(process.env.WAITING_ROOM_CAPACITY || 500);
    const until = Math.floor(Date.now() / 1000) + 60;
    await t.redis.zadd(admitted, ...Array.from({ length: capacity }, (_, i) => [until, `other-${i}`]).flat());

    const join = (u) => t.call('POST', '/queue/join', { token: u.token, body: { eventId } });
    const status = (u) => t.call('GET', `/queue/status?eventId=${eventId}`, { token: u.token });
    assert.deepEqual((await join(user)).body, { status: 'waiting', position: 1 });
    assert.deepEqual((await join(next)).body, { status: 'waiting', position: 2 });
    assert.deepEqual((await join(user)).body, { status: 'waiting', position: 1 }, 'joining again keeps your place');

    await t.redis.zrem(admitted, 'other-0');
    assert.equal((await status(user)).body.status, 'admitted');
    assert.deepEqual((await status(next)).body, { status: 'waiting', position: 1 });
    assert.equal((await t.reserve(next, ticketId)).status, 403);
    const held = await t.reserve(user, ticketId);
    assert.equal(held.status, 201);

    await t.redis.zrem(admitted, user.id);
    assert.deepEqual((await t.reserve(user, ticketId)).body, held.body, 'a holder can return to pay after their turn ends');
    assert.equal((await t.reserve(next, ticketId)).status, 403);
  });

  test('logins are rate limited, and a forged X-Forwarded-For does not help', async () => {
    const statuses = await Promise.all(Array.from({ length: 45 }, (_, i) =>
      t.call('POST', '/user/login', { body: {}, headers: { 'x-forwarded-for': `10.0.0.${i}` } }).then((r) => r.status)));
    assert.ok(statuses.filter((s) => s === 429).length >= 5, statuses.join());
    const counters = await t.redis.keys('rl:login:*');
    if (counters.length) await t.redis.del(counters);
  });
});

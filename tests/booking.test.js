import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import Stripe from 'stripe';
import * as t from './helpers.js';

after(t.cleanUp);

describe('booking', { concurrency: true }, () => {
  test('reserve, pay, and own the ticket', async () => {
    const user = await t.createUser();
    const { eventId, ticketIds: [ticketId, other] } = await t.createEvent({ seats: 2 });
    const { status, body } = await t.reserve(user, ticketId);
    assert.equal(status, 201);
    assert.equal(body.amount, 5000);
    const holdSeconds = (new Date(body.expiresAt) - Date.now()) / 1000;
    assert.ok(holdSeconds > 590 && holdSeconds <= 601, `held for ${holdSeconds}s`);

    const { body: page } = await t.call('GET', `/event/${eventId}`);
    const seen = Object.fromEntries(page.tickets.map((ticket) => [ticket.id, ticket.is_available]));
    assert.deepEqual(seen, { [ticketId]: false, [other]: true }, 'a held seat shows as unavailable');

    assert.equal((await t.pay(body.payment.paymentIntentId)).body.webhookStatus, 200);
    await t.bookingReaches(user, body.bookingId, 'confirmed');
    assert.deepEqual(await t.ticketRow(ticketId), { is_available: false, user_id: user.id });
    assert.equal((await t.reserve(await t.createUser(), ticketId)).status, 409, 'sold tickets stay sold');
  });

  test('my bookings: only mine, newest first, without expired holds', async () => {
    const [user, other] = await Promise.all([t.createUser(), t.createUser()]);
    const { eventId, ticketIds } = await t.createEvent({ seats: 4, name: 'List Test' });
    const list = async (u) => (await t.call('GET', '/booking/list', { token: u.token })).body;
    assert.deepEqual(await list(user), []);

    const bought = (await t.reserve(user, ticketIds[0])).body;
    await t.pay(bought.payment.paymentIntentId);
    await t.bookingReaches(user, bought.bookingId, 'confirmed');
    const held = (await t.reserve(user, ticketIds[1])).body;
    const expired = (await t.reserve(user, ticketIds[2])).body;
    await t.db.query("UPDATE bookings SET status = 'expired' WHERE id = $1", [expired.bookingId]);
    await t.reserve(other, ticketIds[3]);

    const mine = await list(user);
    assert.deepEqual(mine.map((b) => [b.bookingId, b.status]), [[held.bookingId, 'pending'], [bought.bookingId, 'confirmed']]);
    assert.deepEqual([mine[1].event.id, mine[1].event.name, mine[1].seat, mine[1].venue.city], [eventId, 'List Test', 'A1', 'Testville']);
    assert.equal((await list(other)).length, 1);
    assert.equal((await t.call('GET', '/booking/list')).status, 401);
  });

  test('100 people race for one ticket and exactly one gets it', async () => {
    const { ticketIds: [ticketId] } = await t.createEvent();
    const users = await Promise.all(Array.from({ length: 100 }, t.createUser));
    const results = await Promise.all(users.map((user) => t.reserve(user, ticketId)));
    const count = (status) => results.filter((r) => r.status === status).length;
    assert.deepEqual([count(201), count(409)], [1, 99]);
  });

  test('two paid bookings for one ticket: one sale, one refund', async () => {
    const [a, b] = await Promise.all([t.createUser(), t.createUser()]);
    const { ticketIds: [ticketId] } = await t.createEvent();
    const first = (await t.reserve(a, ticketId)).body;
    await t.redis.del(`lock:ticket:${ticketId}`); // the worst case: the lock is lost
    const second = (await t.reserve(b, ticketId)).body;
    await Promise.all([t.pay(first.payment.paymentIntentId), t.pay(second.payment.paymentIntentId)]);

    const statuses = await t.eventually(async () => {
      const { rows } = await t.db.query('SELECT status, payment_intent_id FROM bookings WHERE ticket_id = $1 ORDER BY status', [ticketId]);
      return rows.every((r) => ['confirmed', 'refunded'].includes(r.status)) && rows;
    });
    assert.deepEqual(statuses.map((r) => r.status), ['confirmed', 'refunded']);
    assert.equal((await t.stripeIntent(statuses[0].payment_intent_id)).refunded, undefined);
    assert.equal((await t.stripeIntent(statuses[1].payment_intent_id)).refunded, true);
  });

  test('PUT /booking/confirm cannot be used without paying or on a stranger\'s payment', async () => {
    const [owner, thief] = await Promise.all([t.createUser(), t.createUser()]);
    const { ticketIds: [ticketId] } = await t.createEvent();
    const { bookingId, payment } = (await t.reserve(owner, ticketId)).body;
    const confirm = (user) => t.call('PUT', '/booking/confirm', {
      token: user.token, body: { ticketId, paymentDetails: { paymentIntentId: payment.paymentIntentId } },
    });
    const drained = () => t.eventually(async () => (await t.redis.xlen('stream:booking-confirm')) === 0, { what: 'queue to drain' });

    assert.equal((await confirm(owner)).status, 202);
    await drained();
    assert.equal((await t.ticketRow(ticketId)).is_available, true, 'unpaid');

    await t.pay(payment.paymentIntentId, { webhook: false });
    await confirm(thief);
    await drained();
    assert.equal((await t.ticketRow(ticketId)).is_available, true, 'claimed by a stranger');

    await Promise.all([confirm(owner), confirm(owner), confirm(owner)]);
    await t.bookingReaches(owner, bookingId, 'confirmed');
    assert.equal((await t.ticketRow(ticketId)).user_id, owner.id);
    assert.equal((await t.call('GET', `/booking/${bookingId}`, { token: thief.token })).status, 404);
  });

  test('an unpaid hold expires: payment cancelled, ticket free again', async () => {
    const [a, b] = await Promise.all([t.createUser(), t.createUser()]);
    const { ticketIds: [ticketId] } = await t.createEvent();
    const { bookingId, payment } = (await t.reserve(a, ticketId)).body;
    await t.db.query("UPDATE bookings SET expires_at = now() - interval '1 second' WHERE id = $1", [bookingId]);
    await t.bookingReaches(a, bookingId, 'expired');
    assert.equal((await t.stripeIntent(payment.paymentIntentId)).status, 'canceled');
    await t.eventually(async () => (await t.reserve(b, ticketId)).status === 201, { what: 'ticket to be reservable' });
  });

  test('a payment whose webhook got lost is still honoured', async () => {
    const user = await t.createUser();
    const { ticketIds: [ticketId] } = await t.createEvent();
    const { bookingId, payment } = (await t.reserve(user, ticketId)).body;
    await t.pay(payment.paymentIntentId, { webhook: false });
    await t.db.query("UPDATE bookings SET expires_at = now() - interval '1 second' WHERE id = $1", [bookingId]);
    await t.bookingReaches(user, bookingId, 'confirmed');
    assert.equal((await t.ticketRow(ticketId)).user_id, user.id);
  });

  test('reserving again returns the same reservation', async () => {
    const user = await t.createUser();
    const { ticketIds: [ticketId] } = await t.createEvent();
    const first = await t.reserve(user, ticketId);
    assert.deepEqual((await t.reserve(user, ticketId)).body, first.body);
  });

  test('changing the case of a ticket id does not bypass its hold', async () => {
    const [a, b] = await Promise.all([t.createUser(), t.createUser()]);
    const { ticketIds: [ticketId] } = await t.createEvent();
    assert.equal((await t.reserve(a, ticketId)).status, 201);
    assert.equal((await t.reserve(b, ticketId.toUpperCase())).status, 409);
  });

  test('one user can hold at most six tickets, even with parallel requests', async () => {
    const user = await t.createUser();
    const { ticketIds } = await t.createEvent({ seats: 12 });
    const results = await Promise.all(ticketIds.map((id) => t.reserve(user, id)));
    assert.equal(results.filter((r) => r.status === 201).length, 6);
    assert.equal(results.filter((r) => r.body.error?.code === 'TOO_MANY_HOLDS').length, 6);
    const locks = await t.redis.exists(ticketIds.map((id) => `lock:ticket:${id}`));
    assert.equal(locks, 6, 'refused requests hold nothing');
  });

  test('a booking whose payment Stripe does not know is closed', async () => {
    const user = await t.createUser();
    const { ticketIds: [ticketId] } = await t.createEvent();
    const { bookingId } = (await t.reserve(user, ticketId)).body;
    await t.db.query("UPDATE bookings SET payment_intent_id = 'pi_gone' || id, expires_at = now() - interval '1 second' WHERE id = $1", [bookingId]);
    await t.bookingReaches(user, bookingId, 'expired');
  });

  test('forged webhooks are rejected', async () => {
    const payload = JSON.stringify({ id: 'evt_1', object: 'event', type: 'payment_intent.succeeded', data: { object: { id: 'pi_1' } } });
    const forged = new Stripe('sk_test_x').webhooks.generateTestHeaderString({ payload, secret: 'whsec_wrong' });
    for (const headers of [{}, { 'stripe-signature': forged }]) {
      assert.equal((await t.call('POST', '/booking/webhook', { body: payload, headers })).status, 400);
    }
  });

  test('bad input', async () => {
    const user = await t.createUser();
    assert.equal((await t.reserve(user, 'nope')).status, 400);
    assert.equal((await t.reserve(user, '00000000-0000-4000-8000-000000000000')).status, 404);
    assert.equal((await t.call('POST', '/booking/reserve', { token: user.token, body: '{bad' })).status, 400);
  });
});

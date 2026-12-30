import { randomUUID } from 'node:crypto';
import { CURRENCY, HttpError, createCache, intEnv, keys, logger, withTransaction } from '@tm/shared';
import { releaseLock } from './lock.js';

const MAX_HOLDS_PER_USER = 6;

export function createReservations({ db, redis, stripe }) {
  const cached = createCache(redis);
  const ttlSeconds = intEnv('RESERVATION_TTL_SECONDS', 600);

  const unavailable = () => new HttpError(409, 'TICKET_UNAVAILABLE', 'This ticket is held or sold');

  function paymentUnavailable(err) {
    logger.error({ err }, 'Stripe request failed');
    throw new HttpError(502, 'PAYMENT_UNAVAILABLE', 'Could not start the payment, please try again');
  }

  /** Repeating a reserve request returns the reservation the user already holds. */
  async function resume(userId, ticketId, bookingId) {
    const { rows: [booking] } = await db.query(
      `SELECT id, amount, currency, payment_intent_id, expires_at FROM bookings
       WHERE id = $1 AND user_id = $2 AND status = 'pending' AND payment_intent_id IS NOT NULL`, [bookingId, userId]);
    if (!booking) throw unavailable();
    return present(booking, ticketId, await stripe.paymentIntents.retrieve(booking.payment_intent_id).catch(paymentUnavailable));
  }

  const present = (booking, ticketId, intent) => ({
    bookingId: booking.id,
    ticketId,
    amount: booking.amount,
    currency: booking.currency,
    expiresAt: booking.expires_at,
    payment: { paymentIntentId: intent.id, clientSecret: intent.client_secret },
  });

  /** Checked before locking, so people still in the waiting room cannot block a seat. Cached, so a surge stays off Postgres. */
  async function assertAdmitted(ticketId, userId) {
    const event = await cached(`cache:ticket-event:${ticketId}`, 60, async () => {
      const { rows } = await db.query(
        'SELECT e.id, e.is_high_demand FROM tickets t JOIN events e ON e.id = t.event_id WHERE t.id = $1', [ticketId]);
      return rows[0];
    });
    if (!event) throw new HttpError(404, 'NOT_FOUND', 'Ticket not found');
    if (!event.is_high_demand) return;
    const expires = await redis.zscore(keys.admitted(event.id), userId);
    if (!expires || Number(expires) * 1000 <= Date.now()) {
      throw new HttpError(403, 'QUEUE_REQUIRED', 'Join the waiting room for this event first: POST /queue/join');
    }
  }

  /** One transaction per user at a time, so parallel requests cannot slip past the limit. */
  const insertBooking = (bookingId, ticketId, userId, price) => withTransaction(db, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [userId]);
    const { rows: [{ holds }] } = await tx.query(
      "SELECT count(*)::int AS holds FROM bookings WHERE user_id = $1 AND status = 'pending' AND expires_at > now()", [userId]);
    if (holds >= MAX_HOLDS_PER_USER) {
      throw new HttpError(409, 'TOO_MANY_HOLDS', `You can hold at most ${MAX_HOLDS_PER_USER} tickets at a time`);
    }
    const { rows } = await tx.query(
      `INSERT INTO bookings (id, ticket_id, user_id, amount, currency, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6)) RETURNING id, amount, currency, expires_at`,
      [bookingId, ticketId, userId, price, CURRENCY, ttlSeconds]);
    return rows[0];
  });

  async function reserve(userId, ticketId) {
    try {
      await assertAdmitted(ticketId, userId);
    } catch (err) {
      // An admission can end before the hold does. Whoever already holds the ticket may still come back to pay.
      const holder = err.code === 'QUEUE_REQUIRED' && await redis.get(keys.ticketLock(ticketId));
      if (!holder) throw err;
      return resume(userId, ticketId, holder).catch((cause) => { throw cause.code === 'TICKET_UNAVAILABLE' ? err : cause; });
    }
    const bookingId = randomUUID();
    // In a surge the losers stop here, without reaching Postgres or Stripe.
    // GET returns the current holder. It can be us: after a dropped connection the client sends the command again.
    const holder = await redis.set(keys.ticketLock(ticketId), bookingId, 'EX', ttlSeconds, 'NX', 'GET').catch((err) => {
      releaseLock(redis, ticketId, bookingId).catch(() => {}); // a timed-out command may still run
      throw err;
    });
    if (holder && holder !== bookingId) return resume(userId, ticketId, holder);

    try {
      // Read after taking the lock, so a sale that just completed is visible.
      const { rows: [ticket] } = await db.query(
        `SELECT t.price, t.is_available, e.starts_at > now() AS upcoming
         FROM tickets t JOIN events e ON e.id = t.event_id WHERE t.id = $1`, [ticketId]);
      if (!ticket) throw new HttpError(404, 'NOT_FOUND', 'Ticket not found');
      if (!ticket.is_available) throw unavailable();
      if (!ticket.upcoming) throw new HttpError(409, 'EVENT_STARTED', 'This event has already started');

      const booking = await insertBooking(bookingId, ticketId, userId, ticket.price);
      const intent = await stripe.paymentIntents.create(
        // Cards settle at once; slower methods could still be processing when the hold ends.
        { amount: booking.amount, currency: booking.currency, payment_method_types: ['card'], metadata: { bookingId } },
        { idempotencyKey: bookingId },
      ).catch(paymentUnavailable);
      const { rowCount: stillOpen } = await db.query(
        "UPDATE bookings SET payment_intent_id = $2 WHERE id = $1 AND status = 'pending'", [bookingId, intent.id]);
      if (!stillOpen) throw unavailable();
      return present(booking, ticketId, intent);
    } catch (err) {
      // The client never received a payment secret, so nothing can be paid: undo the hold.
      await Promise.allSettled([
        releaseLock(redis, ticketId, bookingId),
        db.query("UPDATE bookings SET status = 'expired' WHERE id = $1 AND status = 'pending'", [bookingId]),
      ]);
      throw err;
    }
  }

  return { reserve };
}

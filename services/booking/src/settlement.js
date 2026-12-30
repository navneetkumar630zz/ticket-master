import { logger, withTransaction } from '@tm/shared';
import { releaseLock } from './lock.js';

/**
 * Turns payments into tickets. Everything here can safely run more than once and concurrently,
 * because the webhook, PUT /booking/confirm, queue redeliveries and the sweeper may all report
 * the same payment.
 *
 * Postgres alone decides who gets a ticket. The Redis lock only keeps people from competing for
 * the same seat; losing it can cause a refund but never a double sale.
 */
export function createSettlement({ db, redis, stripe }) {
  async function refund(booking) {
    try {
      await stripe.refunds.create({ payment_intent: booking.payment_intent_id }, { idempotencyKey: `refund-${booking.id}` });
    } catch (err) {
      if (err.code !== 'charge_already_refunded') throw err;
    }
    await db.query("UPDATE bookings SET status = 'refunded' WHERE id = $1 AND status = 'refund_pending'", [booking.id]);
    logger.warn({ bookingId: booking.id }, 'ticket was no longer available, payment refunded');
  }

  /** `claim` holds what a client asserted about the payment. Webhooks assert nothing. */
  async function confirm({ paymentIntentId, ...claim }) {
    // Check our own records first, so made-up payment ids never cost a Stripe call.
    const { rows: [known] } = await db.query('SELECT user_id, ticket_id, status FROM bookings WHERE payment_intent_id = $1', [paymentIntentId]);
    if (!known || known.status === 'confirmed' || known.status === 'refunded') return;
    if (claim.userId && (claim.userId !== known.user_id || claim.ticketId !== known.ticket_id)) return;

    // Ask Stripe rather than trust the message: this is what makes PUT /booking/confirm safe.
    let intent;
    try {
      intent = await stripe.paymentIntents.retrieve(paymentIntentId);
    } catch (err) {
      if (err.code === 'resource_missing') return;
      throw err;
    }
    if (intent.status !== 'succeeded') return;

    const booking = await withTransaction(db, async (tx) => {
      const { rows: [row] } = await tx.query('SELECT * FROM bookings WHERE payment_intent_id = $1 FOR UPDATE', [paymentIntentId]);
      if (row.status !== 'pending' && row.status !== 'expired') return row;

      const paid = intent.amount_received === row.amount && intent.currency === row.currency;
      const sold = paid && (await tx.query(
        'UPDATE tickets SET is_available = false, user_id = $2 WHERE id = $1 AND is_available', [row.ticket_id, row.user_id])).rowCount === 1;
      const status = sold ? 'confirmed' : 'refund_pending';
      await tx.query('UPDATE bookings SET status = $2 WHERE id = $1', [row.id, status]);
      return { ...row, status, justSold: sold };
    });
    if (booking.status === 'refund_pending') await refund(booking);
    if (booking.justSold) {
      logger.info({ bookingId: booking.id, ticketId: booking.ticket_id }, 'ticket sold');
      // Best effort. Anyone else still holding this ticket is swept up now instead of being allowed to pay.
      await Promise.allSettled([
        releaseLock(redis, booking.ticket_id, booking.id),
        db.query("UPDATE bookings SET expires_at = now() WHERE ticket_id = $1 AND status = 'pending'", [booking.ticket_id]),
      ]);
    }
  }

  /**
   * Close a booking whose hold has ended. Cancelling the payment first means it cannot be paid
   * late; if it turns out to be paid already (say, a lost webhook), it is confirmed instead.
   */
  async function settleOverdue(booking) {
    if (booking.status === 'refund_pending') return refund(booking);
    if (booking.payment_intent_id) {
      try {
        await stripe.paymentIntents.cancel(booking.payment_intent_id);
      } catch (err) {
        // A payment Stripe does not know (another account's key) can never be paid either: just expire.
        if (err.code !== 'resource_missing') {
          if (err.code !== 'payment_intent_unexpected_state') throw err;
          const { status } = await stripe.paymentIntents.retrieve(booking.payment_intent_id);
          if (status === 'succeeded') return confirm({ paymentIntentId: booking.payment_intent_id });
          if (status !== 'canceled') return; // still processing: look again next time
        }
      }
    }
    await db.query("UPDATE bookings SET status = 'expired' WHERE id = $1 AND status = 'pending'", [booking.id]);
    await releaseLock(redis, booking.ticket_id, booking.id);
  }

  return { confirm, settleOverdue };
}

import express from 'express';
import { z } from 'zod';
import { HttpError, createPool, createRedis, createStripe, parse, startService, userId, uuid } from '@tm/shared';
import { createReservations } from './reservations.js';
import { createSettlement } from './settlement.js';
import { startConfirmWorker, startSweeper } from './workers.js';

const db = createPool();
const redis = createRedis();
const stripe = createStripe();
const reservations = createReservations({ db, redis, stripe });
const settlement = createSettlement({ db, redis, stripe });
const worker = startConfirmWorker({ redis, confirm: settlement.confirm });
const sweeper = startSweeper({ db, redis, settle: settlement.settleOverdue });

const reserveBody = z.object({ ticketId: uuid });
const MAX_LISTED = 200;
const bookingParams = z.object({ bookingId: uuid });

startService({
  name: 'booking-service',
  async onShutdown() {
    await Promise.all([worker.stop(), sweeper.stop()]);
    await Promise.all([db.end(), redis.quit()]);
  },
  routes(app) {
    app.use(express.json({ limit: '10kb' }));

    app.post('/booking/reserve', async (req, res) => {
      const { ticketId } = parse(reserveBody, req.body);
      res.status(201).json(await reservations.reserve(userId(req), ticketId));
    });

    app.get('/booking/list', async (req, res) => {
      const { rows } = await db.query(
        `SELECT b.id AS "bookingId", b.ticket_id AS "ticketId", b.status, b.amount, b.currency, b.expires_at AS "expiresAt", t.seat,
                json_build_object('id', e.id, 'name', e.name, 'type', e.type, 'startsAt', e.starts_at) AS event,
                json_build_object('name', v.name, 'city', v.city) AS venue
         FROM bookings b JOIN tickets t ON t.id = b.ticket_id JOIN events e ON e.id = t.event_id JOIN venues v ON v.id = e.venue_id
         WHERE b.user_id = $1 AND b.status <> 'expired'
         ORDER BY b.created_at DESC LIMIT $2`, [userId(req), MAX_LISTED]);
      res.json(rows);
    });

    app.get('/booking/:bookingId', async (req, res) => {
      const { bookingId } = parse(bookingParams, req.params);
      const { rows } = await db.query(
        `SELECT id AS "bookingId", ticket_id AS "ticketId", status, amount, currency, expires_at AS "expiresAt"
         FROM bookings WHERE id = $1 AND user_id = $2`, [bookingId, userId(req)]);
      if (!rows[0]) throw new HttpError(404, 'NOT_FOUND', 'Booking not found');
      res.json(rows[0]);
    });
  },
});

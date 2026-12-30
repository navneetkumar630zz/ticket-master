import express from 'express';
import { z } from 'zod';
import { HttpError, createRedis, createStripe, env, keys, logger, parse, startService, userId, uuid } from '@tm/shared';
import { createWaitingRoom } from './waiting-room.js';

const WEBHOOK_SECRET = env('STRIPE_WEBHOOK_SECRET');
const redis = createRedis();
const stripe = createStripe();
const room = createWaitingRoom(redis);

const confirmBody = z.object({
  ticketId: uuid,
  paymentDetails: z.object({ paymentIntentId: z.string().regex(/^pi_\w{1,200}$/) }),
});
const eventRef = z.object({ eventId: uuid });

/** Park a confirmation for the booking service, which drains the stream at its own pace. */
const enqueue = (message) => redis.xadd(keys.confirmStream, '*', 'message', JSON.stringify(message));

startService({
  name: 'queue-service',
  onShutdown: () => redis.quit(),
  routes(app) {
    // Needs the untouched bytes to check the signature, so it goes before the JSON parser.
    app.post('/booking/webhook', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
      let event;
      try {
        event = stripe.webhooks.constructEvent(req.body, req.get('stripe-signature') ?? '', WEBHOOK_SECRET);
      } catch (err) {
        logger.warn({ err: err.message }, 'rejected webhook');
        throw new HttpError(400, 'BAD_SIGNATURE', 'Invalid Stripe signature');
      }
      if (event.type === 'payment_intent.succeeded') await enqueue({ paymentIntentId: event.data.object.id });
      res.json({ received: true });
    });

    app.use(express.json({ limit: '10kb' }));

    app.put('/booking/confirm', async (req, res) => {
      const { ticketId, paymentDetails } = parse(confirmBody, req.body);
      await enqueue({ paymentIntentId: paymentDetails.paymentIntentId, ticketId, userId: userId(req) });
      res.status(202).json({ status: 'queued' });
    });

    app.post('/queue/join', async (req, res) => {
      const { eventId } = parse(eventRef, req.body);
      res.json(await room.enter(eventId, userId(req), { join: true }));
    });

    app.get('/queue/status', async (req, res) => {
      const { eventId } = parse(eventRef, req.query);
      res.json(await room.enter(eventId, userId(req), { join: false }));
    });
  },
});

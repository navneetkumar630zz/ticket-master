// Development stand-in for the few Stripe endpoints we use, so the real Stripe SDK can run
// without an account. POST /test/payment_intents/:id/pay plays the part of the customer paying.
import { randomBytes } from 'node:crypto';
import express from 'express';
import Stripe from 'stripe';

const { WEBHOOK_URL, STRIPE_WEBHOOK_SECRET, PORT = 3000 } = process.env;
const stripe = new Stripe('sk_test_fake');
const intents = new Map();
const byIdempotencyKey = new Map();
const newId = (prefix) => `${prefix}_${randomBytes(12).toString('hex')}`;

const fail = (res, status, code, message) => res.status(status).json({ error: { type: 'invalid_request_error', code, message } });
const find = (req, res, next) => {
  req.intent = intents.get(req.params.id);
  if (!req.intent) return fail(res, 404, 'resource_missing', 'No such payment_intent');
  next();
};

const app = express();
app.use(express.urlencoded({ extended: true }), express.json());
app.get('/health', (req, res) => res.json({ status: 'ok' }));

app.post('/v1/payment_intents', (req, res) => {
  const key = req.get('idempotency-key');
  if (key && byIdempotencyKey.has(key)) return res.json(byIdempotencyKey.get(key));
  const id = newId('pi');
  const intent = {
    id, object: 'payment_intent', amount: Number(req.body.amount), amount_received: 0, currency: req.body.currency,
    metadata: req.body.metadata ?? {}, status: 'requires_payment_method', client_secret: `${id}_secret_${randomBytes(8).toString('hex')}`,
  };
  intents.set(id, intent);
  if (key) byIdempotencyKey.set(key, intent);
  res.json(intent);
});
app.get('/v1/payment_intents/:id', find, (req, res) => res.json(req.intent));
app.post('/v1/payment_intents/:id/cancel', find, (req, res) => {
  if (['succeeded', 'canceled'].includes(req.intent.status)) {
    return fail(res, 400, 'payment_intent_unexpected_state', `Cannot cancel: status is ${req.intent.status}`);
  }
  req.intent.status = 'canceled';
  res.json(req.intent);
});
app.post('/v1/refunds', (req, res) => {
  const intent = intents.get(req.body.payment_intent);
  if (!intent) return fail(res, 404, 'resource_missing', 'No such payment_intent');
  if (intent.refunded) return fail(res, 400, 'charge_already_refunded', 'Already refunded');
  intent.refunded = true;
  res.json({ id: newId('re'), object: 'refund', amount: intent.amount, payment_intent: intent.id, status: 'succeeded' });
});

// Body: { "webhook": false } simulates a webhook that never arrives.
app.post('/test/payment_intents/:id/pay', find, async (req, res) => {
  if (req.intent.status !== 'requires_payment_method') {
    return fail(res, 400, 'payment_intent_unexpected_state', `Cannot pay: status is ${req.intent.status}`);
  }
  Object.assign(req.intent, { status: 'succeeded', amount_received: req.intent.amount });
  let webhookStatus = null;
  if (req.body?.webhook !== false) {
    const payload = JSON.stringify({ id: newId('evt'), object: 'event', type: 'payment_intent.succeeded', data: { object: req.intent } });
    const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: STRIPE_WEBHOOK_SECRET });
    webhookStatus = await fetch(WEBHOOK_URL, {
      method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signature }, body: payload,
    }).then((r) => r.status, () => 0);
  }
  res.json({ id: req.intent.id, status: req.intent.status, webhookStatus });
});

app.listen(PORT);

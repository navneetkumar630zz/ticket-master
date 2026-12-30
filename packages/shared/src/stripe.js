import Stripe from 'stripe';
import { env } from './env.js';
import { logger } from './logger.js';

export function createStripe() {
  const secretKey = env('STRIPE_SECRET_KEY');
  const host = process.env.STRIPE_API_HOST;
  if (!host) return new Stripe(secretKey, { maxNetworkRetries: 2, timeout: 8000 });

  if (!secretKey.startsWith('sk_test_')) throw new Error('STRIPE_API_HOST (fake Stripe) only works with an sk_test_ key');
  logger.warn({ host }, 'using fake Stripe: no real payments are made');
  return new Stripe(secretKey, { host, port: 3000, protocol: 'http', maxNetworkRetries: 1, timeout: 8000 });
}

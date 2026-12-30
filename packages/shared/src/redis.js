import { Redis } from 'ioredis';
import { env } from './env.js';
import { logger } from './logger.js';

/** Every Redis key used by more than one service. {braces} keep an event's keys on one cluster node. */
export const keys = {
  ticketLock: (ticketId) => `lock:ticket:${ticketId}`,
  waiting: (eventId) => `room:{${eventId}}:waiting`,
  admitted: (eventId) => `room:{${eventId}}:admitted`,
  sequence: (eventId) => `room:{${eventId}}:seq`,
  confirmStream: 'stream:booking-confirm',
};

/** For uses that can do without Redis: fail at once when it is down, rather than waiting for a reconnect. */
export const OPTIONAL_REDIS = { enableOfflineQueue: false, commandTimeout: 250 };

export function createRedis(options = {}) {
  const redis = new Redis(env('REDIS_URL'), { maxRetriesPerRequest: 1, commandTimeout: 2000, ...options });
  redis.on('error', (err) => logger.error({ err: err.message }, 'redis error'));
  return redis;
}

/**
 * Cache-aside read. Concurrent misses in this process share one load, and a Redis outage
 * falls through to the loader. `load` returns undefined for "not found", which is not cached.
 */
export function createCache(redis) {
  const inFlight = new Map();
  return async function cached(key, ttlSeconds, load) {
    const hit = await redis.get(key).catch(() => null);
    if (hit) return JSON.parse(hit);
    if (!inFlight.has(key)) {
      const pending = (async () => {
        const value = await load();
        if (value !== undefined) await redis.set(key, JSON.stringify(value), 'EX', ttlSeconds).catch(() => {});
        return value;
      })().finally(() => inFlight.delete(key));
      inFlight.set(key, pending);
    }
    return inFlight.get(key);
  };
}

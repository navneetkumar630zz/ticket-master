// Runs without the stack: real client errors from a port where nothing listens must count as outages.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OPTIONAL_REDIS, createPool, createRedis, isOutage } from '@tm/shared';

process.env.REDIS_URL = 'redis://127.0.0.1:1';

test('unreachable Redis and Postgres are outages', async () => {
  const pool = createPool('postgres://x:x@127.0.0.1:1/x');
  await assert.rejects(pool.query('SELECT 1'), isOutage);
  await pool.end();
  for (const options of [{}, OPTIONAL_REDIS, { commandTimeout: 1 }]) {
    const redis = createRedis(options);
    await assert.rejects(redis.get('x'), isOutage);
    redis.disconnect();
  }
});

test('database shutdown and overload are outages; bugs are not', () => {
  for (const code of ['57P01', '57P03', '57014', '53300', '08006']) assert.ok(isOutage(Object.assign(new Error('x'), { code })), code);
  for (const err of [new TypeError('x is not a function'), Object.assign(new Error('x'), { code: '23505' }), Object.assign(new Error('x'), { code: '42601' })]) {
    assert.ok(!isOutage(err), err.message);
  }
});

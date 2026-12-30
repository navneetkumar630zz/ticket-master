import pg from 'pg';
import { env, intEnv } from './env.js';
import { logger } from './logger.js';

export function createPool(connectionString = env('DATABASE_URL')) {
  const pool = new pg.Pool({
    connectionString,
    max: intEnv('DB_POOL_SIZE', 10),
    connectionTimeoutMillis: 3000,
    statement_timeout: 5000,
  });
  pool.on('error', (err) => logger.error({ err }, 'idle postgres client failed'));
  return pool;
}

export async function withTransaction(pool, fn) {
  const client = await pool.connect();
  let broken;
  // A checked-out client has no error listener of its own; without one, a dropped connection kills the process.
  const onError = (err) => { broken = err; };
  client.on('error', onError);
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((e) => { broken = e; });
    throw err;
  } finally {
    client.off('error', onError);
    client.release(broken);
  }
}

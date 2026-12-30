import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

const dir = new URL('../infra/postgres/migrations/', import.meta.url);
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
await db.query('SELECT pg_advisory_lock(1)'); // one migrator at a time
await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)');

for (const name of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
  const { rowCount } = await db.query('SELECT 1 FROM schema_migrations WHERE name = $1', [name]);
  if (rowCount) continue;
  try {
    await db.query('BEGIN');
    await db.query(await readFile(new URL(name, dir), 'utf8'));
    await db.query('INSERT INTO schema_migrations VALUES ($1)', [name]);
    await db.query('COMMIT');
    console.log(`applied ${name}`);
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  }
}
await db.end();

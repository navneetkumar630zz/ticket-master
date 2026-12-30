// These tests run against the live stack started by `npm run up`. Every file uses its own data.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Redis } from 'ioredis';
import jwt from 'jsonwebtoken';
import pg from 'pg';

export const API = 'http://localhost:8000';
export const CDN = 'http://localhost:8080';
const FAKE_STRIPE = 'http://localhost:12111';

export const db = new pg.Pool({ connectionString: `postgres://ticketmaster:${process.env.POSTGRES_PASSWORD}@127.0.0.1:5433/ticketmaster` });
export const redis = new Redis('redis://127.0.0.1:6380');

const created = { events: [], venues: [], performers: [], users: [] };

export async function call(method, path, { token, body, base = API, headers } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }), ...headers },
    body: body && (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json, headers: res.headers };
}

export async function createUser() {
  const id = randomUUID();
  await db.query("INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, 'Test', 'x')", [id, `${id}@example.test`]);
  created.users.push(id);
  return { id, token: jwt.sign({}, process.env.JWT_SECRET, { subject: id, expiresIn: '1h' }) };
}

export async function createEvent({ name = 'Test Event', seats = 1, highDemand = false, city = 'Testville' } = {}) {
  const [eventId, venueId, performerId] = [randomUUID(), randomUUID(), randomUUID()];
  created.events.push(eventId); created.venues.push(venueId); created.performers.push(performerId);
  await db.query("INSERT INTO venues (id, name, address, city) VALUES ($1, 'Test Hall', 'x', $2)", [venueId, city]);
  await db.query("INSERT INTO performers (id, name) VALUES ($1, 'Test Act')", [performerId]);
  await db.query(
    `INSERT INTO events (id, venue_id, performer_id, name, type, starts_at, is_high_demand)
     VALUES ($1, $2, $3, $4, 'other', now() + interval '2 years', $5)`, [eventId, venueId, performerId, name, highDemand]);
  const { rows } = await db.query(
    "INSERT INTO tickets (event_id, seat, price) SELECT $1, 'A' || n, 5000 FROM generate_series(1, $2::int) n RETURNING id", [eventId, seats]);
  return { eventId, venueId, performerId, ticketIds: rows.map((row) => row.id) };
}

export const reserve = (user, ticketId) => call('POST', '/booking/reserve', { token: user.token, body: { ticketId } });
export const pay = (intentId, body = {}) => call('POST', `/test/payment_intents/${intentId}/pay`, { base: FAKE_STRIPE, body });
export const stripeIntent = async (id) => (await call('GET', `/v1/payment_intents/${id}`, { base: FAKE_STRIPE })).body;
export const ticketRow = async (id) => (await db.query('SELECT is_available, user_id FROM tickets WHERE id = $1', [id])).rows[0];

export async function eventually(check, { timeout = 15_000, what = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await check();
    if (last) return last;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

export const bookingReaches = (user, bookingId, status) => eventually(async () => {
  const { body } = await call('GET', `/booking/${bookingId}`, { token: user.token });
  return body.status === status;
}, { what: `booking to be ${status}`, timeout: 25_000 });

export async function cleanUp() {
  await db.query('DELETE FROM bookings WHERE user_id = ANY($1)', [created.users]);
  await db.query('DELETE FROM tickets WHERE event_id = ANY($1)', [created.events]);
  await db.query('DELETE FROM events WHERE id = ANY($1)', [created.events]);
  await db.query('DELETE FROM venues WHERE id = ANY($1)', [created.venues]);
  await db.query('DELETE FROM performers WHERE id = ANY($1)', [created.performers]);
  await db.query('DELETE FROM users WHERE id = ANY($1)', [created.users]);
  await db.end();
  redis.disconnect();
}

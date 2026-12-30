// Demo data: 500 events with 100 tickets each. IDs are derived from names, so re-running adds nothing.
import { createHash } from 'node:crypto';
import pg from 'pg';

const id = (key) => createHash('md5').update(key).digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
const pick = (list, i) => list[i % list.length];

const venues = [
  ['Wankhede Stadium', 'D Road, Churchgate', 'Mumbai', 18.9389, 72.8258],
  ['Jawaharlal Nehru Stadium', 'Pragati Vihar', 'Delhi', 28.5828, 77.2344],
  ['Chinnaswamy Stadium', 'MG Road', 'Bengaluru', 12.9788, 77.5996],
  ['Madison Square Garden', '4 Pennsylvania Plaza', 'New York', 40.7505, -73.9934],
  ['The O2 Arena', 'Peninsula Square', 'London', 51.503, 0.0032],
].map((v) => ({ id: id(v[0]), v }));
const acts = {
  concert: ['Coldplay', 'Taylor Swift', 'Arijit Singh', 'Imagine Dragons'],
  sports: ['Mumbai Indians', 'New York Knicks', 'Arsenal'],
  theater: ['Hamilton Cast', 'The Lion King Company'],
  other: ['Trevor Noah', 'Zakir Khan'],
};
const labels = { concert: 'Live in Concert', sports: 'Home Game', theater: 'On Stage', other: 'Comedy Night' };

const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
await db.query('BEGIN');
for (const { id: venueId, v } of venues) {
  await db.query('INSERT INTO venues (id, name, address, city, latitude, longitude, seat_map) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING',
    [venueId, ...v, { rows: 'ABCDEFGHIJ'.split(''), seatsPerRow: 10 }]);
}
for (const name of Object.values(acts).flat()) {
  await db.query('INSERT INTO performers (id, name) VALUES ($1,$2) ON CONFLICT DO NOTHING', [id(name), name]);
}
for (let i = 0; i < 500; i++) {
  const type = pick(Object.keys(acts), i);
  const act = pick(acts[type], Math.floor(i / 4));
  const venue = pick(venues, Math.floor(i / 4));
  const eventId = id(`event-${i}`);
  await db.query(
    `INSERT INTO events (id, venue_id, performer_id, name, type, description, starts_at, is_high_demand)
     VALUES ($1,$2,$3,$4,$5,$6, date_trunc('hour', now()) + make_interval(days => $7), $8) ON CONFLICT DO NOTHING`,
    [eventId, venue.id, id(act), `${act} ${labels[type]} #${i + 1}`, type, `${act} at ${venue.v[0]}, ${venue.v[2]}.`, 7 + (i % 180), i < 3]);
  await db.query(
    `INSERT INTO tickets (id, event_id, seat, price)
     SELECT md5($1::text || r || s)::uuid, $1::uuid, chr(64 + r) || s, 15000 - r * 1000
     FROM generate_series(1, 10) r, generate_series(1, 10) s ON CONFLICT DO NOTHING`, [eventId]);
}
await db.query('COMMIT');
console.log('seeded 5 venues, 11 performers, 500 events, 50000 tickets');
await db.end();

import { z } from 'zod';
import { CURRENCY, HttpError, OPTIONAL_REDIS, createCache, createPool, createRedis, env, keys, parse, startService, uuid } from '@tm/shared';

const LIST_TTL_SECONDS = 30;
const DETAILS_TTL_SECONDS = 300;
const TICKETS_TTL_SECONDS = 2;

// Point DATABASE_READ_URL at a read replica to take reads off the primary.
const db = createPool(process.env.DATABASE_READ_URL || env('DATABASE_URL'));
const redis = createRedis(OPTIONAL_REDIS);
const cached = createCache(redis);

const listQuery = z.object({
  location: z.string().trim().toLowerCase().min(1).max(100).optional(),
  type: z.enum(['concert', 'sports', 'theater', 'other']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  // Opaque to clients: "<starts_at>|<event id>" of the last event they saw.
  cursor: z.base64url().max(200)
    .transform((value) => Buffer.from(value, 'base64url').toString().split('|'))
    .pipe(z.tuple([z.iso.datetime({ offset: true }), uuid]))
    .optional(),
});
const eventParams = z.object({ eventId: uuid });

async function listEvents({ location, type, limit, cursor }) {
  const { rows } = await db.query(
    `SELECT e.id, e.name, e.type, e.banner_image AS "bannerImage", e.starts_at AS "startsAt",
            v.id AS "venueId", v.name AS "venueName", v.city, p.id AS "performerId", p.name AS "performerName",
            to_char(e.starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS position
     FROM events e JOIN venues v ON v.id = e.venue_id JOIN performers p ON p.id = e.performer_id
     WHERE e.starts_at > now()
       AND ($1::text IS NULL OR lower(v.city) = $1)
       AND ($2::text IS NULL OR e.type = $2)
       AND ($3::timestamptz IS NULL OR (e.starts_at, e.id) > ($3, $4::uuid))
     ORDER BY e.starts_at, e.id LIMIT $5`,
    [location ?? null, type ?? null, cursor?.[0] ?? null, cursor?.[1] ?? null, limit],
  );
  const last = rows.length === limit ? rows.at(-1) : undefined;
  return {
    nextCursor: last && Buffer.from(`${last.position}|${last.id}`).toString('base64url'),
    events: rows.map(({ position, ...event }) => event),
  };
}

async function loadDetails(eventId) {
  const { rows } = await db.query(
    `SELECT json_build_object('id', e.id, 'venueId', e.venue_id, 'performerId', e.performer_id, 'name', e.name,
              'type', e.type, 'description', e.description, 'bannerImage', e.banner_image, 'startsAt', e.starts_at,
              'isHighDemand', e.is_high_demand) AS event,
            json_build_object('id', v.id, 'name', v.name, 'address', v.address, 'city', v.city,
              'location', json_build_object('latitude', v.latitude, 'longitude', v.longitude), 'seatMap', v.seat_map) AS venue,
            json_build_object('id', p.id, 'name', p.name, 'photo', p.photo) AS performer
     FROM events e JOIN venues v ON v.id = e.venue_id JOIN performers p ON p.id = e.performer_id
     WHERE e.id = $1`, [eventId]);
  return rows[0];
}

/** Sold state comes from Postgres; seats held by an unfinished checkout are overlaid from the Redis locks. */
async function loadTickets(eventId) {
  const { rows } = await db.query(
    'SELECT id, event_id AS "eventId", seat, price, is_available FROM tickets WHERE event_id = $1 ORDER BY length(seat), seat', [eventId]);
  if (!rows.length) return rows;
  const locks = await redis.mget(rows.map((ticket) => keys.ticketLock(ticket.id))).catch(() => []);
  return rows.map((ticket, i) => ({ ...ticket, currency: CURRENCY, is_available: ticket.is_available && !locks[i] }));
}

const cdnCache = (res, seconds) => res.set('Cache-Control', `public, max-age=0, s-maxage=${seconds}`);

startService({
  name: 'event-service',
  onShutdown: () => Promise.all([db.end(), redis.quit()]),
  routes(app) {
    app.get('/event/list', async (req, res) => {
      const query = parse(listQuery, req.query);
      const key = `cache:events:${JSON.stringify([query.location, query.type, query.limit, query.cursor])}`;
      const { events, nextCursor } = await cached(key, LIST_TTL_SECONDS, () => listEvents(query));
      if (nextCursor) res.set('X-Next-Cursor', nextCursor);
      cdnCache(res, LIST_TTL_SECONDS).json(events);
    });

    app.get('/event/:eventId', async (req, res) => {
      const { eventId } = parse(eventParams, req.params);
      const details = await cached(`cache:event:${eventId}`, DETAILS_TTL_SECONDS, () => loadDetails(eventId));
      if (!details) throw new HttpError(404, 'NOT_FOUND', 'Event not found');
      const tickets = await cached(`cache:event-tickets:${eventId}`, TICKETS_TTL_SECONDS, () => loadTickets(eventId));
      cdnCache(res, TICKETS_TTL_SECONDS).json({
        ...details,
        event: { ...details.event, ticketIds: tickets.map((ticket) => ticket.id) },
        tickets,
      });
    });
  },
});

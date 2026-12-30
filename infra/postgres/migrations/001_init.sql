CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL UNIQUE CHECK (email = lower(email)),
  name          text NOT NULL,
  photo         text,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE venues (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name      text NOT NULL,
  address   text NOT NULL,
  city      text NOT NULL,
  latitude  double precision,
  longitude double precision,
  seat_map  jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX venues_city_idx ON venues (lower(city));

CREATE TABLE performers (
  id    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name  text NOT NULL,
  photo text
);

CREATE TABLE events (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  venue_id       uuid NOT NULL REFERENCES venues,
  performer_id   uuid NOT NULL REFERENCES performers,
  name           text NOT NULL,
  type           text NOT NULL CHECK (type IN ('concert', 'sports', 'theater', 'other')),
  description    text NOT NULL DEFAULT '',
  banner_image   text,
  starts_at      timestamptz NOT NULL,
  -- Turns on the virtual waiting room for this event.
  is_high_demand boolean NOT NULL DEFAULT false
);
CREATE INDEX events_venue_starts_idx ON events (venue_id, starts_at, id);
CREATE INDEX events_starts_idx ON events (starts_at, id);
CREATE INDEX events_performer_idx ON events (performer_id);

-- An event's ticketIds[] is derived from tickets.event_id rather than stored twice.
CREATE TABLE tickets (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id     uuid NOT NULL REFERENCES events,
  seat         text NOT NULL,
  price        integer NOT NULL CHECK (price > 0), -- minor units (cents)
  is_available boolean NOT NULL DEFAULT true,
  user_id      uuid REFERENCES users,
  UNIQUE (event_id, seat),
  -- A ticket has an owner exactly when it is sold.
  CHECK (is_available = (user_id IS NULL))
);

-- One row per reservation attempt: ties a Stripe payment to a ticket and a user.
CREATE TABLE bookings (
  id                uuid PRIMARY KEY,
  ticket_id         uuid NOT NULL REFERENCES tickets,
  user_id           uuid NOT NULL REFERENCES users,
  amount            integer NOT NULL,
  currency          text NOT NULL,
  payment_intent_id text UNIQUE,
  status            text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'confirmed', 'expired', 'refund_pending', 'refunded')),
  expires_at        timestamptz NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now()
);
-- The database itself refuses to sell a ticket twice.
CREATE UNIQUE INDEX bookings_one_confirmed_per_ticket ON bookings (ticket_id) WHERE status = 'confirmed';
CREATE INDEX bookings_open_idx ON bookings (expires_at) WHERE status IN ('pending', 'refund_pending');

-- What the indexer streams to OpenSearch. Tickets are left out: they change constantly and are not searched.
CREATE PUBLICATION search_publication FOR TABLE events, venues, performers;

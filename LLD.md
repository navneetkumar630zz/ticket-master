# Low-level design

How each part of the backend works in detail. For setup and usage see the [README](README.md).

1. [Components](#1-components)
2. [Data model](#2-data-model)
3. [API contracts](#3-api-contracts)
4. [Gateway](#4-gateway)
5. [Reading events](#5-reading-events)
6. [Search and change data capture](#6-search-and-change-data-capture)
7. [Booking](#7-booking)
8. [Waiting room](#8-waiting-room)
9. [Redis keys](#9-redis-keys)
10. [Failure behaviour](#10-failure-behaviour)
11. [Scaling](#11-scaling)
12. [Configuration](#12-configuration)
13. [Known limits](#13-known-limits)

## 1. Components

```mermaid
flowchart LR
  client([Client]) -->|GET /event/*| cdn[CDN<br/>nginx :8080]
  client -->|everything else| lb[Load balancer<br/>nginx :8000]
  stripe[(Stripe)] -->|webhook| lb
  cdn --> gw[gateway]
  lb --> gw
  gw --> user[user-service]
  gw --> event[event-service]
  gw --> search[search-service]
  gw --> booking[booking-service]
  gw --> queue[queue-service]
  user --> pg[(Postgres)]
  event --> pg
  booking --> pg
  user & event & booking & queue & gw --> redis[(Redis)]
  queue -.->|stream| booking
  booking --> stripe
  search --> os[(OpenSearch)]
  pg -.->|logical replication| indexer[indexer] --> os
```

All services share one Postgres database. They are stateless, so any of them can run as several replicas.

`startService` in `packages/shared` gives each one the same behaviour:

- `GET /health`, security headers, a request id and JSON access logs.
- Requests without the gateway's `x-internal-token` get `403`. The gateway itself is exempt.
- On `SIGTERM` it stops accepting connections, finishes requests in progress, runs `onShutdown`, and exits. After 9 seconds it is forced to exit.

## 2. Data model

```mermaid
erDiagram
  venues ||--o{ events : hosts
  performers ||--o{ events : performs
  events ||--o{ tickets : has
  users |o--o{ tickets : owns
  tickets ||--o{ bookings : "is attempted by"
  users ||--o{ bookings : makes

  users { uuid id PK
    text email UK "lowercase"
    text name
    text photo
    text password_hash }
  venues { uuid id PK
    text name
    text address
    text city
    float latitude
    float longitude
    jsonb seat_map }
  performers { uuid id PK
    text name
    text photo }
  events { uuid id PK
    uuid venue_id FK
    uuid performer_id FK
    text name
    text type "concert, sports, theater, other"
    text description
    text banner_image
    timestamptz starts_at
    bool is_high_demand "turns on the waiting room" }
  tickets { uuid id PK
    uuid event_id FK
    text seat
    int price "cents"
    bool is_available
    uuid user_id FK "null until sold" }
  bookings { uuid id PK
    uuid ticket_id FK
    uuid user_id FK
    int amount
    text currency
    text payment_intent_id UK
    text status
    timestamptz expires_at }
```

Constraints that protect bookings:

| Constraint | Guarantees |
|---|---|
| Unique `bookings (ticket_id) WHERE status = 'confirmed'` | A ticket has at most one confirmed booking |
| `CHECK (is_available = (user_id IS NULL))` on tickets | A ticket has an owner exactly when it is sold |
| Unique `tickets (event_id, seat)` | A seat exists once per event |
| Unique `bookings (payment_intent_id)` | A payment belongs to one booking |

Indexes by query:

| Index | Used for |
|---|---|
| `events (starts_at, id)`, `events (venue_id, starts_at, id)`, `venues (lower(city))` | Event list, with and without a city |
| `events (performer_id)` | Finding events to re-index when a performer changes |
| `tickets (event_id, seat)` | Tickets of an event |
| `bookings (expires_at)` where `pending` or `refund_pending` | Sweeper |
| `bookings (user_id)` where `pending` | Counting a user's holds |
| `bookings (user_id, created_at)` where not `expired` | Listing a user's bookings |

An event's `ticketIds[]` is derived from `tickets.event_id`. A held ticket still has `is_available = true` in
Postgres; holds exist only as Redis locks and pending bookings.

## 3. API contracts

Errors are always `{ "error": { "code", "message" } }`. These can come from most routes:

| Error | Meaning |
|---|---|
| `400 INVALID_INPUT` | A field is missing or invalid |
| `400` or `413 BAD_REQUEST` | The body is not valid JSON, or is too large |
| `401 UNAUTHENTICATED` | No valid token on an authenticated route (🔒) |
| `404 NOT_FOUND` | No such route |
| `429 RATE_LIMITED` | Too many requests. The webhook is not limited |
| `500 INTERNAL` | Unexpected failure: a bug, not an outage |
| `503 UNAVAILABLE` | Try again shortly. A service took over 15 seconds, or it, Postgres, Redis or OpenSearch is unreachable. `isOutage` in `packages/shared` tells these apart from bugs |

| Route | Input | Success | Specific errors |
|---|---|---|---|
| `POST /user/register` | `email`, `password` (8–128), `name`, `photo?` (https) | `201 { user, token }` | `409 EMAIL_TAKEN` |
| `POST /user/login` | `email`, `password` | `200 { user, token }` | `401 BAD_CREDENTIALS` |
| `GET /user/me` 🔒 | | `200 { id, email, name, photo }` | `404 NOT_FOUND` |
| `GET /event/list` | `location?`, `type?`, `limit?` (1–100, default 20), `cursor?` | `200 Event[]`, header `X-Next-Cursor` | |
| `GET /event/search` | `term`, `location?`, `type?`, `limit?` (1–50, default 20), `page?` (1–50) | `200 Event[]` | |
| `GET /event/:eventId` | | `200 { event, venue, performer, tickets }` | `404 NOT_FOUND` |
| `POST /booking/reserve` 🔒 | `ticketId` | `201` reservation, below | See below |
| `PUT /booking/confirm` 🔒 | `ticketId`, `paymentDetails.paymentIntentId` | `202 { status: "queued" }` | |
| `GET /booking/list` 🔒 | | `200` the caller's latest 200 bookings, newest first, without expired ones: `{ bookingId, ticketId, status, amount, currency, expiresAt, seat, event: { id, name, type, startsAt }, venue: { name, city } }[]` | |
| `GET /booking/:bookingId` 🔒 | | `200 { bookingId, ticketId, status, amount, currency, expiresAt }` | `404 NOT_FOUND`, also for other people's bookings |
| `POST /booking/webhook` | Stripe event, signed | `200 { received: true }` | `400 BAD_SIGNATURE` |
| `POST /queue/join` 🔒 | `eventId` | `200` waiting room state | |
| `GET /queue/status` 🔒 | `eventId` | `200` waiting room state | |

**Reservation**

```json
{
  "bookingId": "…", "ticketId": "…", "amount": 14000, "currency": "usd", "expiresAt": "2026-12-30T15:17:26.578Z",
  "payment": { "paymentIntentId": "pi_…", "clientSecret": "pi_…_secret_…" }
}
```

| Reserve error | Meaning |
|---|---|
| `403 QUEUE_REQUIRED` | High-demand event, and the user has not been admitted |
| `404 NOT_FOUND` | No such ticket |
| `409 TICKET_UNAVAILABLE` | Held by someone else, or sold |
| `409 TOO_MANY_HOLDS` | The user already holds 6 tickets |
| `409 EVENT_STARTED` | Too late to book |
| `502 PAYMENT_UNAVAILABLE` | Stripe could not start the payment; the hold is undone |

**Waiting room state** is one of `{ "status": "waiting", "position": 12 }`,
`{ "status": "admitted", "expiresInSeconds": 300 }` or `{ "status": "not_joined" }`.

`PUT /booking/confirm` returns `202` even when the payment id is unknown or belongs to someone else, because it is
checked later. The booking's status is the only real answer.

## 4. Gateway

Each request goes through these steps:

1. Drop any `x-user-id` the client sent, and set `x-internal-token`.
2. On 🔒 routes, verify the JWT (HS256, 12-hour expiry) and set `x-user-id` from its subject.
3. Apply a rate limit.
4. Proxy to the service, with a 15-second timeout. Bodies are streamed, never parsed.

| Limit, per minute | Default | Counted by |
|---|---|---|
| Register and login together | 20 | IP |
| Event routes | 600 | IP |
| 🔒 routes together | 120 | User |

Counters are fixed one-minute windows in Redis, shared by all replicas. If Redis is down, requests are allowed.
nginx overwrites `X-Forwarded-For`, so clients cannot choose the IP they are counted under.

Passwords are hashed with scrypt (N=2¹⁵, r=8, p=3) and a random salt. Login does the same work for unknown emails, so
timing does not reveal which emails are registered.

## 5. Reading events

| Data | CDN | Redis | Source |
|---|---|---|---|
| Event list | 30 s | 30 s | Postgres |
| Search results | 10 s | none | OpenSearch |
| Event, venue, performer | 2 s | 300 s | Postgres |
| Tickets of an event | 2 s | 2 s | Postgres, plus Redis locks |
| User profile | never | 300 s | Postgres |

- **CDN.** Concurrent requests for an uncached URL are collapsed into one. An expired page is served while one request refreshes it, and also when the origin fails. A page nobody requests for 30 seconds is dropped, so an old copy is not shown after a quiet spell. During an outage, a page that keeps being requested stays available, and stale, until the origin is back.
- **Redis.** `createCache` is cache-aside. Concurrent misses in one process share one query, and if Redis fails the query runs directly.
- **Availability.** A ticket is shown as available if Postgres says it is unsold and no `lock:ticket:*` key exists. The display can be slightly out of date; reserving always checks again.
- **Pagination.** The list is ordered by `(starts_at, id)`. The cursor is the last row's pair in base64url, so pages stay fast and stable at any depth.

`DATABASE_READ_URL` points event-service at a read replica.

## 6. Search and change data capture

**Query.** Every word must match somewhere in `searchText`, a combined copy of name, description, performer, venue and
city, with typos allowed. Matches in the name (×3) and performer (×2) rank higher. City, type and "not started yet"
are filters.

**Indexing.** The indexer reads the logical replication slot `search_indexer`, which covers `events`, `venues` and
`performers`. Tickets are left out because they change constantly and are not searched.

```mermaid
sequenceDiagram
  participant I as indexer (leader)
  participant P as Postgres
  participant O as OpenSearch
  loop at once while there are changes, otherwise every 500 ms
    I->>P: peek at up to 500 changes (slot does not move)
    I->>P: which events are affected? read their current rows
    I->>O: bulk index, or delete events that are gone
    I->>P: advance the slot past those changes
  end
```

- **Nothing is lost.** A crash before the last step replays the same changes. Indexing copies the current row, so repeating it is harmless.
- **500 is a soft limit.** Postgres only stops between transactions, so a large transaction arrives whole.
- **One leader.** Replicas compete for a Postgres advisory lock and retry every 5 seconds. Postgres frees the lock when the leader's connection closes.
- **Full copy.** Happens when the slot or index is new. `_meta.copied` in the index mapping records that one finished, so an interrupted copy starts again. Documents left over from before the copy are deleted at the end.
- **Dead indexer.** Postgres keeps at most 2 GB of WAL for the slot. Beyond that the slot is lost, and the indexer replaces it and does a full copy.

## 7. Booking

### Booking states

```mermaid
stateDiagram-v2
  [*] --> pending: reserve
  pending --> confirmed: paid, ticket free
  pending --> expired: unpaid when the hold ends, or reserve failed
  pending --> refund_pending: paid, but ticket sold or amount wrong
  expired --> confirmed: late payment, ticket free
  expired --> refund_pending: late payment, ticket sold
  refund_pending --> refunded: Stripe refund done
  confirmed --> [*]
  refunded --> [*]
```

The two transitions out of `expired` are a safety net. They should not normally happen, because the payment is
cancelled before a booking expires.

### Reserve

```mermaid
sequenceDiagram
  actor U as User
  participant B as booking-service
  participant R as Redis
  participant P as Postgres
  participant S as Stripe
  U->>B: POST /booking/reserve
  B->>R: high-demand event? admitted? (event cached 60 s)
  B->>R: SET lock:ticket:{id} bookingId EX 600 NX GET
  alt someone holds it
    B->>P: is it this user's own pending booking?
    B-->>U: 201 same reservation, or 409
  else lock taken
    B->>P: read ticket: unsold, event not started
    B->>P: count the user's holds, insert pending booking
    B->>S: create PaymentIntent (idempotency key = bookingId)
    B->>P: save payment_intent_id, if still pending
    B-->>U: 201 with clientSecret
  end
```

- **Order matters.** The ticket is read after the lock is taken, so a sale that just finished is seen. The waiting room is checked before, so people who are not admitted cannot block seats. Someone who already holds the ticket can still get their reservation back after their admission ends.
- **Any failure after locking** releases the lock and expires the booking. The client never got the payment secret, so nothing can be paid.
- **`GET` in the lock command** returns the current holder. If a dropped connection makes the client send the command twice, the service recognises its own lock.
- **The hold limit** is counted under a per-user advisory lock, so parallel requests cannot exceed it.

### Confirm

```mermaid
sequenceDiagram
  participant S as Stripe
  participant Q as queue-service
  participant R as Redis stream
  participant W as booking worker
  participant P as Postgres
  S->>Q: POST /booking/webhook (signed)
  Q->>R: XADD { paymentIntentId }
  Q-->>S: 200
  W->>R: XREADGROUP, up to 10
  W->>P: known booking, not already finished?
  W->>S: did this payment succeed?
  rect rgba(128, 128, 128, 0.15)
    note over W,P: one transaction
    W->>P: SELECT booking FOR UPDATE
    W->>P: UPDATE tickets SET sold WHERE id AND is_available
    W->>P: booking = confirmed, or refund_pending if no row changed
  end
  opt refund_pending
    W->>S: refund (idempotency key = refund-bookingId)
    W->>P: booking = refunded
  end
  W->>R: XACK and XDEL
```

`PUT /booking/confirm` adds the same message plus the user and ticket ids, which must match the booking.

**Why a ticket cannot be sold twice.** Two confirmations for one ticket both try to update the same row. Postgres
runs them one after the other, and the second no longer matches `is_available`, so it is refunded. This holds even if
the Redis lock is lost.

**Retries.** A failed message stays unacknowledged and is picked up again after 30 seconds, by any replica. After 10
deliveries it is dropped and the sweeper takes over.

### Sweeper

Every 10 seconds one replica takes up to 200 overdue bookings:

| Booking | Action |
|---|---|
| `pending`, payment can be cancelled | Cancel the payment, mark `expired`, release the lock |
| `pending`, payment had succeeded | Confirm it (the webhook was lost) |
| `pending`, payment still processing | Look again next round |
| `pending`, no payment, or one Stripe does not know | Mark `expired`, release the lock |
| `refund_pending` | Try the refund again |

When a ticket is sold, other pending bookings for it become overdue at once, so the next sweep cancels their payments.

## 8. Waiting room

Only for events with `is_high_demand = true`. Each event has two sorted sets: `waiting`, scored by arrival number, and
`admitted`, scored by expiry time. One Lua script does everything atomically on every join and status call:

1. Remove expired admissions.
2. On join, add the user to the end of the line, unless already waiting or admitted. Joining again keeps the place.
3. Admit people from the front while fewer than `WAITING_ROOM_CAPACITY` (500) are admitted.
4. Return the user's state.

An admission lasts `WAITING_ROOM_ADMISSION_SECONDS` (300) and is not used up by reserving. There is no background job:
the line moves when anyone in it polls. Clients should poll every few seconds.

## 9. Redis keys

| Key | Type | TTL | Purpose |
|---|---|---|---|
| `lock:ticket:{ticketId}` | string, booking id | 600 s | Ticket hold |
| `lock:sweeper` | string | 9.5 s | One sweep per round |
| `stream:booking-confirm` | stream, group `booking-service` | none | Confirmation queue |
| `room:{<eventId>}:waiting`, `room:{<eventId>}:seq` | sorted set, counter | 24 h, while someone waits | The line |
| `room:{<eventId>}:admitted` | sorted set | 300 s | Who may buy |
| `rl:{name}:{ip or user}:{minute}` | counter | 60 s | Rate limits |
| `cache:events:{filters}` | JSON | 30 s | Event list |
| `cache:event:{eventId}` | JSON | 300 s | Event, venue, performer |
| `cache:event-tickets:{eventId}` | JSON | 2 s | Tickets |
| `cache:ticket-event:{ticketId}` | JSON | 60 s | Is this ticket's event high demand? |
| `cache:user:{userId}` | JSON | 300 s | Profile |

In the `room:` keys the braces are part of the key: they keep an event's keys on one Redis Cluster node. Elsewhere
braces mark placeholders.

When memory is full, `volatile-ttl` evicts the keys closest to expiry, so short-lived caches tend to go before ticket
holds. Losing a hold can cause a refund, never a double sale. Append-only persistence keeps holds and the queue across
restarts, and can lose about the last second of writes in a crash.

## 10. Failure behaviour

| What fails | Effect | Recovery |
|---|---|---|
| booking-service dies during a confirmation | Confirmation is delayed | Another replica picks it up after 30 s |
| Webhook never arrives, or the queue is lost | Booking stays `pending` | Sweeper confirms it when the hold ends |
| Redis is down | Reserving, the waiting room, `PUT /booking/confirm` and the webhook return `503`. Confirmations and the sweeper pause. Lists, event pages, search and login still work, without holds shown and without rate limits | Automatic. Stripe re-sends failed webhooks |
| OpenSearch is down | Search returns `503`, except pages the CDN still has. Everything else works | Automatic |
| Postgres is down | Cached pages, search and the waiting room work, and confirmations are still accepted and queued. Everything else returns `503` | Automatic. Queued confirmations are retried every 30 s, up to 10 times, then left to the sweeper |
| Postgres drops a connection mid-transaction | The transaction rolls back | Message is retried after 30 s |
| Stripe is down | Reserving returns `502`, or `503` if Stripe hangs for over 15 s. | Confirmations, cancellations and refunds are retried |
| Lead indexer dies | Search results stop updating | A standby takes over within about 5 s |

## 11. Scaling

| Part | How it scales |
|---|---|
| gateway, user, event, search, queue | Add replicas |
| booking | Add replicas. They share the stream, each handling up to 10 confirmations at once |
| indexer | One active, the rest on standby |
| Reads | CDN first, then Redis, then a Postgres read replica |
| Postgres writes | One primary. Each replica of a service opens up to 10 connections, so use a pooler such as PgBouncer before running many |
| Redis | Built for a single node. Redis Cluster needs a cluster client, and event-service's `MGET` over an event's ticket locks must change, or held seats would silently show as available |

## 12. Configuration

Set in `.env`:

| Variable | Default | Used by |
|---|---|---|
| `JWT_SECRET`, `INTERNAL_TOKEN`, `POSTGRES_PASSWORD` | generated | Gateway and user; all services; Postgres |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | fake values | Booking, queue |
| `STRIPE_API_HOST` | `fake-stripe` | Booking, queue. Empty means real Stripe |
| `RESERVATION_TTL_SECONDS` | 600 | Booking |
| `WAITING_ROOM_CAPACITY`, `WAITING_ROOM_ADMISSION_SECONDS` | 500, 300 | Queue |

Also read by the code, but not passed through by `docker-compose.yml` yet: `RATE_LIMIT_PUBLIC`, `RATE_LIMIT_LOGIN`,
`RATE_LIMIT_USER`, `DB_POOL_SIZE`, `DATABASE_READ_URL` and `LOG_LEVEL`.

Fixed in code: 6 holds per user (`reservations.js`), and worker and sweeper timing (`workers.js`).

## 13. Known limits

- **Not load tested at scale.** It has only been measured on one laptop.
- **Idle people use waiting room places.** Someone who leaves is still admitted in turn and takes a place until it expires.
- **The hold limit is per account,** and accounts are free. Determined hoarding needs email verification or bot detection.
- **Tokens cannot be revoked** before their 12 hours are up.
- **Rate limits use fixed windows,** so a client can briefly send up to double the limit across a minute boundary.
- **Location is a city name.** Venue coordinates are stored but not used for distance.
- **Real Stripe is untested.** Only the fake server has been used so far.
- **Synchronous Postgres standbys need care.** The indexer could read a row just before its change becomes visible. This is negligible on a single primary, but should be handled before adding one.

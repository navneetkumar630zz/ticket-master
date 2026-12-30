# Ticketmaster backend

Express microservices for listing, searching and booking event tickets.

## Run it

You need Docker (about 2 GB of free memory) and Node 22+.

```bash
npm install
npm run setup   # creates .env with random secrets
npm run up      # builds and starts everything
npm run seed    # 500 demo events, 50,000 tickets
npm test        # end-to-end tests against the running stack
```

| Address | What it is |
|---|---|
| `http://localhost:8000` | API (load balancer in front of the gateway) |
| `http://localhost:8080` | CDN stand-in, serves `GET /event/*` only |
| `http://localhost:12111` | Fake Stripe, for development |

## What you need to provide

**To develop locally: nothing.** Everything runs in Docker and Stripe is simulated.

**To take real (test-mode) Stripe payments**, edit `.env` and run `npm run up`:

| Setting | Where to get it |
|---|---|
| `STRIPE_SECRET_KEY` | Stripe Dashboard → Developers → API keys (`sk_test_...`) |
| `STRIPE_WEBHOOK_SECRET` | Printed by `stripe listen --forward-to localhost:8000/booking/webhook` (`whsec_...`) |
| `STRIPE_API_HOST` | Leave empty |

**To deploy**, each local container maps to a managed service. Provide its URL or access:

| Local | Production | Setting |
|---|---|---|
| Postgres | RDS / Aurora, with logical replication enabled; optionally a read replica | `DATABASE_URL`, `DATABASE_READ_URL` |
| Redis | ElastiCache, with `volatile-ttl` eviction and persistence | `REDIS_URL` |
| OpenSearch | Amazon OpenSearch Service | `OPENSEARCH_URL` |
| nginx `:8080` / `:8000` | CloudFront / ALB, plus a domain and TLS certificate | none |
| Containers | ECS or EKS | secrets from a secrets manager |

Before going live, generate new secrets, never commit `.env`, use TLS to every data store, and keep every
service except the gateway on a private network.

## API

Errors look like `{ "error": { "code", "message" } }`. Prices are in cents. Authenticated routes take
`Authorization: Bearer <token>`.

| Route | Auth | Notes |
|---|---|---|
| `POST /user/register` | | `{ email, password, name, photo? }` → `{ user, token }` |
| `POST /user/login` | | `{ email, password }` → `{ user, token }` |
| `GET /user/me` | yes | |
| `GET /event/list?location=&type=&limit=&cursor=` | | `location` is a city. Next page: pass the `X-Next-Cursor` response header as `cursor` |
| `GET /event/search?term=&location=&type=&limit=&page=` | | Tolerates typos |
| `GET /event/:eventId` | | `{ event, venue, performer, tickets }` |
| `POST /booking/reserve` | yes | `{ ticketId }` → a 10-minute hold and a Stripe `clientSecret` |
| `PUT /booking/confirm` | yes | `{ ticketId, paymentDetails: { paymentIntentId } }` → `202`, then poll the booking |
| `GET /booking/list` | yes | Your bookings with event, venue and seat, newest first |
| `GET /booking/:bookingId` | yes | `pending`, `confirmed`, `expired`, `refund_pending` or `refunded` |
| `POST /booking/webhook` | signature | Called by Stripe |
| `POST /queue/join` | yes | `{ eventId }` → your place in the waiting room |
| `GET /queue/status?eventId=` | yes | Poll until `admitted` |

`type` is `concert`, `sports`, `theater` or `other`.

### Try a booking

```bash
API=http://localhost:8000
TOKEN=$(curl -s $API/user/register -H 'content-type: application/json' \
  -d '{"email":"me@example.com","password":"password123","name":"Me"}' | jq -r .token)
EVENT=$(curl -s "$API/event/search?term=coldplay&location=mumbai" | jq -r '.[-1].id')
TICKET=$(curl -s $API/event/$EVENT | jq -r 'first(.tickets[] | select(.is_available)).id')
BOOKING=$(curl -s $API/booking/reserve -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d "{\"ticketId\":\"$TICKET\"}")

# Play the customer paying. With real Stripe, the frontend does this with the clientSecret.
curl -s -X POST localhost:12111/test/payment_intents/$(jq -r .payment.paymentIntentId <<<$BOOKING)/pay
sleep 1; curl -s $API/booking/$(jq -r .bookingId <<<$BOOKING) -H "authorization: Bearer $TOKEN"
```

## How it works

This is a summary. [LLD.md](LLD.md) has the schema, flows and failure handling in detail.

```
client ─┬─ CDN (GET /event/*) ─┐
        └──────────────────────┴─ gateway ─┬─ user-service ───── Postgres, Redis
             auth, rate limits, routing    ├─ event-service ──── Postgres, Redis
                                           ├─ search-service ─── OpenSearch ◄─ indexer ◄─ Postgres (CDC)
                                           ├─ booking-service ── Postgres, Redis, Stripe
                                           └─ queue-service ──── Redis stream ─► booking-service
```

**Booking never double-sells.**
1. *Reserve* takes a 10-minute lock in Redis. In a surge, everyone but the winner
   is turned away before reaching Postgres or Stripe. One user can hold at most six tickets.
2. The customer pays Stripe. The webhook goes into the queue, so a burst of payments cannot overwhelm booking.
3. A worker asks Stripe whether the payment really succeeded, then runs
   `UPDATE tickets ... WHERE is_available` in a transaction. Postgres alone decides who owns the ticket, and a
   unique index backs that up. If a lock is ever lost and two people pay, the second is refunded.
4. A sweeper closes overdue holds. It cancels the Stripe payment first, so nobody can pay late. If it finds
   the payment did succeed (a lost webhook), it issues the ticket.

**Search stays up and fresh.** The indexer follows Postgres's replication log, so changes appear in search within
a couple of seconds. It only advances after indexing, so a crash replays changes rather than losing them. If
OpenSearch goes down, the CDN keeps serving searches that people are still making.

**Surges.** The CDN sends one request per URL to the origin and serves everyone else from cache. Set
`is_high_demand` on an event to require a turn in the waiting room, which admits `WAITING_ROOM_CAPACITY`
people at a time. Every service is stateless:

```bash
docker compose up -d --no-recreate --scale gateway=3 --scale booking-service=3 --scale event-service=2 --scale indexer=2
```

## Where this differs from the original design

- **Stripe calls `POST /booking/webhook`, not `PUT /booking/confirm`.** Stripe can only send signed `POST`s in its
  own format. `PUT /booking/confirm` stays for the client. Both feed the same queue and are safe to repeat.
- **A `bookings` table** ties each payment to a ticket and user. Refunds and retries depend on it.
- **`ticketIds[]` is derived** from `tickets.event_id` instead of being stored twice.
- **Events gained `type` and `starts_at`**, which the list and search filters need.
- **The OpenSearch client is used** because the Elasticsearch client refuses to connect to AWS OpenSearch.
- **Queue messages use Redis Streams**, which avoids running Kafka as well.

## Layout

```
services/       gateway, user, event, search, booking, queue, indexer
packages/shared config, errors, logging, Postgres, Redis, Stripe, service bootstrap
dev/fake-stripe development stand-in for Stripe
infra/          nginx config, SQL migrations
tests/          end-to-end tests
```

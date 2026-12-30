# Ticketmaster backend

Express microservices (plain JavaScript, ES modules, Node 22+, npm workspaces) for listing, searching and booking
event tickets. Everything runs in Docker Compose.

- [README.md](README.md): setup, API, what production needs
- [LLD.md](LLD.md): schema, flows, Redis keys, failure handling. Read the relevant section before changing booking, queue or indexer code, and update it when behaviour changes.

## Commands

```bash
npm install && npm run setup   # first time: dependencies, then .env with random secrets
npm run up                     # build and start; also how to apply any code change (no hot reload)
npm run seed                   # 500 events, 50,000 tickets; safe to repeat
npm test                       # end-to-end tests, about 10 s, needs the stack running
node --env-file=.env --test tests/booking.test.js                                   # one file
node --env-file=.env --test --test-name-pattern="race for one" tests/booking.test.js  # one test
docker compose logs -f booking-service
docker compose exec postgres psql -U ticketmaster
docker compose exec redis redis-cli
docker compose down -v         # deletes all local data: ask the user first
```

There is no linter. All tests except `tests/outage.test.js` need the stack. Ports: API 8000, CDN 8080, fake Stripe 12111, Postgres 5433, Redis 6380
(non-default so they do not clash with local installs).

## Where things are

| Path | Role |
|---|---|
| `services/gateway` | Only public service. JWT check, rate limits, routing |
| `services/user` | Register, log in, profile |
| `services/event` | Event list and details |
| `services/search` | Search, reads OpenSearch only |
| `services/booking` | `reservations.js` (hold a ticket), `settlement.js` (payment → ticket, refund, expiry), `workers.js` (queue consumer, sweeper) |
| `services/queue` | Stripe webhook and confirm intake, waiting room |
| `services/indexer` | Postgres → OpenSearch change data capture |
| `packages/shared` | `startService`, `HttpError`, `parse`, `uuid`, `createPool`, `withTransaction`, `createRedis`, `createCache`, `keys`, `createStripe` |
| `dev/fake-stripe` | Development stand-in for Stripe. Never put its behaviour in service code |
| `infra/nginx`, `infra/postgres/migrations` | CDN and load balancer config, schema |

## Rules that keep bookings correct

Breaking one of these can lose money or oversell, often without a test failing.

1. **Postgres decides who owns a ticket**, through `UPDATE tickets ... WHERE id = $1 AND is_available`. The Redis lock only reduces contention; never treat it as proof.
2. **Only `settlement.js` marks tickets sold**, and only after asking Stripe for the payment's status. Never trust a webhook body or client input for that.
3. **Everything in `settlement.js` must be safe to repeat and to run concurrently.** Webhooks, clients, queue redelivery and the sweeper can all report the same payment.
4. **Cancel the Stripe payment before expiring a booking**, so nobody can pay for a ticket they no longer hold.
5. **Release a ticket lock only with `releaseLock`**, which checks that the booking still owns it.
6. **Validate ids with the shared `uuid` schema, not `z.guid()`.** Ids become Redis keys, and an uppercase id once bypassed the hold.
7. **The indexer advances its slot only after indexing.** Advancing earlier loses changes on a crash.

## Conventions

- Services start with `startService({ name, routes, onShutdown })`. Validate input with `parse(schema, input)` and fail with `throw new HttpError(status, 'CODE', 'message')`. Express 5 forwards async errors, so handlers need no try/catch for that. Postgres and Redis outages become `503` by themselves (`isOutage`).
- Get the caller with `userId(req)`, never from the body or query. The gateway sets it.
- A new route needs an entry in `services/gateway/src/index.js`: `authenticate, userLimit` for user routes, `publicLimit` alone for public `/event/` routes (the CDN strips `Authorization`). Keep the gateway free of body parsing: the webhook signature covers the raw bytes.
- Public event responses are cached by the CDN and shared by everyone. Never put user-specific data in them.
- Prices are integers in cents. JSON is camelCase, except `is_available`, which the API spec names that way.
- Redis keys used by several services belong in `keys`. Every key needs a TTL, except the confirm stream.
- Use `createRedis(OPTIONAL_REDIS)` where the service can work without Redis (caches, rate limits). Booking and queue need the default.
- SQL is written by hand and always parameterised. Use `withTransaction` for transactions.
- Comments explain why, not what. Keep the product scope minimal: ask before adding features.

## Common changes

- **Schema:** add the next numbered file in `infra/postgres/migrations`; never edit an applied one. `npm run up` applies it.
- **Search fields:** edit `packages/shared/src/search-index.js`, bump the version in `EVENTS_INDEX`, and update the query in `indexEvents`. The indexer rebuilds the index by itself.
- **New dependency:** `npm install <package> -w @tm/<service>`, then `npm run up`. The image uses `npm ci`, so an outdated `package-lock.json` breaks the build.
- **New service:** create its `package.json`, run `npm install` to update the lockfile, then add a `COPY` line in the `Dockerfile`, a Compose entry, and a proxy with its routes in the gateway.
- **Environment variables:** pass them through in `docker-compose.yml`; being in `.env` is not enough. List them in `.env.example`.
- **nginx:** setting any `proxy_set_header` in a `location` cancels all inherited ones, so repeat them. After editing, run `docker compose restart edge`.

## Tests

- Tests use the live stack, and the files run in parallel. Create your own data with `createUser` and `createEvent` from `tests/helpers.js`, and call `after(cleanUp)`.
- To test expiry, move `bookings.expires_at` into the past and wait for the sweeper (up to 10 s).
- For booking changes, also run with replicas: `docker compose up -d --no-recreate --scale booking-service=3 --scale gateway=3`.

## Security

- Never commit or print `.env`.
- Published ports stay bound to `127.0.0.1`. Only the edge should ever be public.
- Local OpenSearch and Redis have no authentication; that is for development only.

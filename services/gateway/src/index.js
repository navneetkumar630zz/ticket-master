import http from 'node:http';
import { createProxyMiddleware } from 'http-proxy-middleware';
import jwt from 'jsonwebtoken';
import { HttpError, OPTIONAL_REDIS, createRedis, env, errorBody, intEnv, logger, startService } from '@tm/shared';
import { createRateLimiter } from './rate-limit.js';

const JWT_SECRET = env('JWT_SECRET');
const INTERNAL_TOKEN = env('INTERNAL_TOKEN');
const redis = createRedis(OPTIONAL_REDIS);
const limit = createRateLimiter(redis);
const agent = new http.Agent({ keepAlive: true, maxSockets: 512 });

const proxyTo = (service) => createProxyMiddleware({
  target: `http://${service}:3000`,
  agent,
  proxyTimeout: 15_000,
  on: {
    error(err, req, res) {
      logger.error({ service, err: err.message }, 'upstream failed');
      if (res.headersSent || !res.writeHead) return res.destroy?.();
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify(errorBody('UNAVAILABLE', 'Please try again shortly')));
    },
  },
});
const users = proxyTo('user-service');
const events = proxyTo('event-service');
const search = proxyTo('search-service');
const bookings = proxyTo('booking-service');
const queue = proxyTo('queue-service');

/** Services trust these headers, so whatever the client sent is replaced here. */
function stampIdentity(req, res, next) {
  delete req.headers['x-user-id'];
  req.headers['x-internal-token'] = INTERNAL_TOKEN;
  next();
}

function authenticate(req, res, next) {
  const [scheme, token] = (req.get('authorization') ?? '').split(' ');
  try {
    if (scheme.toLowerCase() !== 'bearer') throw new Error('no token');
    req.headers['x-user-id'] = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }).sub;
  } catch {
    throw new HttpError(401, 'UNAUTHENTICATED', 'A valid bearer token is required');
  }
  delete req.headers.authorization;
  next();
}

const byIp = (req) => req.ip;
const byUser = (req) => req.headers['x-user-id'];
const publicLimit = limit('public', intEnv('RATE_LIMIT_PUBLIC', 600), byIp);
const loginLimit = limit('login', intEnv('RATE_LIMIT_LOGIN', 20), byIp);
const userLimit = limit('user', intEnv('RATE_LIMIT_USER', 120), byUser);

startService({
  name: 'gateway',
  internal: false,
  onShutdown: () => redis.quit(),
  routes(app) {
    app.set('trust proxy', 1); // exactly one hop: the load balancer or the CDN
    app.use(stampIdentity);

    app.post(['/user/register', '/user/login'], loginLimit, users);
    app.get('/user/me', authenticate, userLimit, users);

    app.get('/event/list', publicLimit, events);
    app.get('/event/search', publicLimit, search);
    app.get('/event/:eventId', publicLimit, events);

    app.post('/booking/reserve', authenticate, userLimit, bookings);
    app.put('/booking/confirm', authenticate, userLimit, queue);
    app.post('/booking/webhook', queue); // from Stripe, authenticated by signature
    app.get('/booking/list', authenticate, userLimit, bookings);
    app.get('/booking/:bookingId', authenticate, userLimit, bookings);

    app.post('/queue/join', authenticate, userLimit, queue);
    app.get('/queue/status', authenticate, userLimit, queue);
  },
});

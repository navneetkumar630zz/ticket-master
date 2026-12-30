import { randomUUID, timingSafeEqual } from 'node:crypto';
import express from 'express';
import helmet from 'helmet';
import { env, intEnv } from './env.js';
import { HttpError, errorBody, isOutage } from './errors.js';
import { logger } from './logger.js';

function requireInternalToken() {
  const expected = Buffer.from(env('INTERNAL_TOKEN'));
  return (req, res, next) => {
    const actual = Buffer.from(req.get('x-internal-token') ?? '');
    if (actual.length === expected.length && timingSafeEqual(actual, expected)) return next();
    res.status(403).json(errorBody('FORBIDDEN', 'Services accept requests from the gateway only'));
  };
}

/** The user id set by the gateway after it verified the JWT. */
export function userId(req) {
  const id = req.get('x-user-id');
  if (!id) throw new HttpError(401, 'UNAUTHENTICATED', 'Sign in first');
  return id;
}

/**
 * Start an Express service with the shared plumbing: request ids, access logs, health check,
 * gateway-only access, JSON errors and graceful shutdown.
 */
export function startService({ name, routes, internal = true, onShutdown }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet());
  app.get('/health', (req, res) => res.json({ status: 'ok', service: name }));

  app.use((req, res, next) => {
    // Trust an incoming id only from the gateway, so clients cannot inject log content.
    const requestId = (internal && req.get('x-request-id')) || randomUUID();
    req.headers['x-request-id'] = requestId;
    res.set('x-request-id', requestId);
    const start = performance.now();
    res.on('finish', () => logger.info({
      service: name, requestId, method: req.method, path: req.path, status: res.statusCode, ms: Math.round(performance.now() - start),
    }));
    next();
  });
  if (internal) app.use(requireInternalToken());

  routes(app);

  app.use((req, res) => res.status(404).json(errorBody('NOT_FOUND', 'No such route')));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err.status ?? 500;
    if (status >= 500) logger.error({ service: name, requestId: req.get('x-request-id'), err }, 'request failed');
    if (status === 500 && isOutage(err)) return res.status(503).json(errorBody('UNAVAILABLE', 'Briefly unavailable, please try again'));
    // body-parser errors carry a status too; only our own messages are safe to show for 5xx.
    const own = err instanceof HttpError;
    res.status(status).json(errorBody(own ? err.code : status < 500 ? 'BAD_REQUEST' : 'INTERNAL', own || status < 500 ? err.message : 'Something went wrong'));
  });

  const server = app.listen(intEnv('PORT', 3000), (err) => {
    if (err) throw err;
    logger.info({ service: name }, 'listening');
  });
  server.keepAliveTimeout = 65_000; // outlive the proxy's idle connections

  let stopping = false;
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      setTimeout(() => process.exit(1), 9000).unref();
      server.close(async () => {
        await onShutdown?.();
        process.exit(0);
      });
      // Busy keep-alive connections are never idle at one given moment, so keep checking.
      server.closeIdleConnections();
      setInterval(() => server.closeIdleConnections(), 50).unref();
    });
  }
}

import { HttpError, logger } from '@tm/shared';

const WINDOW_SECONDS = 60;
const HIT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return count`;

/** Fixed one-minute windows, counted in Redis so that all gateway replicas share them. */
export function createRateLimiter(redis) {
  return (name, max, identify) => async (req, res, next) => {
    const window = Math.floor(Date.now() / 1000 / WINDOW_SECONDS);
    let count = 0;
    try {
      count = await redis.eval(HIT, 1, `rl:${name}:${identify(req)}:${window}`, WINDOW_SECONDS);
    } catch (err) {
      logger.warn({ err: err.message }, 'rate limiter unavailable, allowing request');
    }
    if (count > max) {
      res.set('Retry-After', String(WINDOW_SECONDS));
      throw new HttpError(429, 'RATE_LIMITED', 'Too many requests, slow down');
    }
    next();
  };
}

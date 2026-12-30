import { keys } from '@tm/shared';

const RELEASE = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`;

/** Free a ticket, but only if this booking still holds it. */
export const releaseLock = (redis, ticketId, bookingId) => redis.eval(RELEASE, 1, keys.ticketLock(ticketId), bookingId);

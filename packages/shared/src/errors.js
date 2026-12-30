import { z } from 'zod';

/**
 * Ids become Redis keys, where case matters, while Postgres ignores it. Without lowercasing, 'ABC...'
 * would bypass the lock held on 'abc...'.
 */
export const uuid = z.guid().toLowerCase();

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const errorBody = (code, message) => ({ error: { code, message } });

const NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EHOSTUNREACH', 'EPIPE']);
// ioredis and pg report some lost connections and timeouts by message only.
const LOST_CONNECTION = /^(Command timed out|Connection is closed|Connection terminated|Stream isn't writeable|LOADING |timeout exceeded when trying to connect|Client has encountered a connection error)/;

/** Did this fail because Postgres or Redis is unreachable or overloaded, rather than because of a bug? */
export const isOutage = (err) => NETWORK_CODES.has(err.code)
  || err.name === 'MaxRetriesPerRequestError'
  || LOST_CONNECTION.test(err.message)
  || /^(08|53|57)\w{3}$/.test(err.code); // SQLSTATE classes: connection, out of resources, shutdown or timeout

/** Validate input with a zod schema, turning failures into a 400. */
export function parse(schema, input) {
  const result = schema.safeParse(input ?? {});
  if (result.success) return result.data;
  const message = result.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
  throw new HttpError(400, 'INVALID_INPUT', message);
}

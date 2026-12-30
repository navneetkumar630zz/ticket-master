/** Prices are integers in the minor unit of this currency (cents). */
export const CURRENCY = 'usd';

export function env(name, fallback) {
  const value = process.env[name] || fallback;
  if (value === undefined) throw new Error(`Missing environment variable ${name}`);
  return value;
}

export function intEnv(name, fallback) {
  const value = Number(env(name, fallback));
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

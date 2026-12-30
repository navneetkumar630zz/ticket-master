// Creates .env with random secrets. Never overwrites an existing file.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

if (existsSync('.env')) {
  console.log('.env already exists, leaving it untouched');
} else {
  const env = readFileSync('.env.example', 'utf8').replace(
    /^(JWT_SECRET|INTERNAL_TOKEN|POSTGRES_PASSWORD)=$/gm,
    (_, key) => `${key}=${randomBytes(32).toString('hex')}`,
  );
  writeFileSync('.env', env, { mode: 0o600 });
  console.log('Created .env with generated secrets');
}

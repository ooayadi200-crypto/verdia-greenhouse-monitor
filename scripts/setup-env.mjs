// Creates a local .env with freshly generated secrets (database password, VAPID keys for web push).
// Never overwrites an existing .env.   Usage: node scripts/setup-env.mjs
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';

if (existsSync('.env')) {
  console.log('.env already exists - left untouched.');
  process.exit(0);
}
const require = createRequire(import.meta.url);
const webpush = require('web-push');
const vapid = webpush.generateVAPIDKeys();
const dbPassword = randomBytes(18).toString('base64url');
let env = readFileSync('.env.example', 'utf8');
const set = (key, value) => { env = env.replace(new RegExp(`^${key}=.*$`, 'm'), `${key}=${value}`); };
set('POSTGRES_PASSWORD', dbPassword);
set('DATABASE_URL', `postgres://verdia:${dbPassword}@localhost:55610/verdia`);
set('VAPID_PUBLIC_KEY', vapid.publicKey);
set('VAPID_PRIVATE_KEY', vapid.privateKey);
writeFileSync('.env', env);
console.log('Created .env with a generated database password and VAPID keys.');

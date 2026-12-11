// Runs a real PostgreSQL server without Docker, for local use only (data in tools/local-db/data).
// Reads the user, password, database and port from the project's .env so the app connects unchanged.
//   node tools/local-db/start.mjs        (leave it running; Ctrl+C stops the database cleanly)
import EmbeddedPostgres from 'embedded-postgres';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const env = readFileSync(path.join(here, '..', '..', '.env'), 'utf8');
const url = new URL(env.match(/^DATABASE_URL=(.+)$/m)[1].trim());
const dataDir = path.join(here, 'data');
const fresh = !existsSync(path.join(dataDir, 'PG_VERSION'));

const pg = new EmbeddedPostgres({
  databaseDir: dataDir, user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
  port: Number(url.port), persistent: true,
  // Windows would otherwise default to a legacy code page.
  initdbFlags: ['--encoding=UTF8', '--locale=C'],
  onLog: () => {}, onError: (e) => console.error(String(e).trim()),
});
if (fresh) await pg.initialise();
await pg.start();
if (fresh) await pg.createDatabase(url.pathname.slice(1));
console.log(`PostgreSQL (no Docker) listening on 127.0.0.1:${url.port}, database "${url.pathname.slice(1)}"`);

const stop = async () => { await pg.stop().catch(() => {}); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
setInterval(() => {}, 1 << 30);

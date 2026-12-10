// Computes the URL of the throw-away test database (same PostgreSQL server as development,
// separate database) so tests never touch development or demo data.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

function devDatabaseUrl(): string {
  if (process.env.TEST_ADMIN_DATABASE_URL) return process.env.TEST_ADMIN_DATABASE_URL;
  const envFile = path.resolve(import.meta.dirname, '../../.env');
  if (existsSync(envFile)) {
    const m = readFileSync(envFile, 'utf8').match(/^DATABASE_URL=(.+)$/m);
    if (m) return m[1].trim();
  }
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  throw new Error('No DATABASE_URL found for tests (.env missing?)');
}
export const adminUrl = devDatabaseUrl();
export const TEST_DB = 'verdia_test';
export const testUrl = adminUrl.replace(/\/[^/?]+(\?.*)?$/, `/${TEST_DB}`);

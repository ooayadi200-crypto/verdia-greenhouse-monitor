import pg from 'pg';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { config } from './config.js';

// int8 and numeric arrive as strings by default; the values we store fit safely in JS numbers.
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: config.dbPoolMax,
  // Fail loudly instead of hanging if the pool is ever exhausted, and never let a forgotten
  // transaction hold locks for long.
  connectionTimeoutMillis: 10_000,
  ...(config.dbSessionTimeouts ? { idle_in_transaction_session_timeout: 60_000 } : {}),
});
pool.on('error', (err) => console.error('[db] idle client error', err.message));

export type Db = { query: (text: string, params?: unknown[]) => Promise<pg.QueryResult<any>> };

/** Run a parameterised query and return the rows. Never build SQL from user input. */
export async function q<T = any>(text: string, params: unknown[] = [], db: Db = pool): Promise<T[]> {
  return (await db.query(text, params)).rows as T[];
}
export async function q1<T = any>(text: string, params: unknown[] = [], db: Db = pool): Promise<T | undefined> {
  return (await db.query(text, params)).rows[0] as T | undefined;
}
export async function exec(text: string, params: unknown[] = [], db: Db = pool): Promise<number> {
  return (await db.query(text, params)).rowCount ?? 0;
}

type TxClient = pg.PoolClient & { afterCommit?: Array<() => unknown> };

/**
 * Runs `fn` in a transaction. IMPORTANT: code running inside must use the client it is given and
 * never the shared pool - taking a second connection while holding one deadlocks the pool as soon
 * as `max` transactions do it at once. Side effects that need the pool (or that must only happen
 * if the data really was saved, such as live events) are registered with onCommit().
 */
export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client: TxClient = await pool.connect();
  client.afterCommit = [];
  // A checked-out client that loses its connection emits 'error'; without a listener Node would
  // crash the whole process. The failing query rejects anyway, so the error is only logged here.
  const onError = (err: Error) => console.error('[db] connection lost during a transaction:', err.message);
  client.on('error', onError);
  let out: T;
  try {
    await client.query('BEGIN');
    out = await fn(client);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    client.afterCommit = undefined;
    client.off('error', onError);
    // Hand a broken connection back as "destroy me" so the pool replaces it.
    client.release(isConnectionError(err) ? (err as Error) : undefined);
    throw err;
  }
  const hooks = client.afterCommit;
  client.afterCommit = undefined;
  client.off('error', onError);
  client.release();
  for (const hook of hooks) {
    try {
      await hook();
    } catch (err) {
      console.error('[db] after-commit hook failed', (err as Error).message);
    }
  }
  return out;
}

export function isConnectionError(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  return ['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', '57P01', '57P02', '57P03', '08006', '08003', '08001'].includes(e?.code ?? '')
    || /Connection terminated|timeout exceeded when trying to connect|Client has encountered a connection error/i.test(e?.message ?? '');
}

/** Waits for the database at start-up instead of exiting (containers often start before their database is ready). */
export async function waitForDatabase(log: (msg: string) => void, attempts = 30, delayMs = 2000): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (err) {
      if (i >= attempts) throw err;
      log(`database not reachable yet (${(err as any).code || (err as Error).message || 'connection failed'}); retry ${i}/${attempts - 1}`);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

/** Defers `fn` until the surrounding transaction has committed; runs it right away outside one. */
export function onCommit(db: Db, fn: () => unknown): void {
  const queue = (db as TxClient).afterCommit;
  if (queue) queue.push(fn);
  else Promise.resolve().then(fn).catch((err) => console.error('[db] deferred action failed', (err as Error).message));
}

function migrationsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const candidate of [path.join(here, 'migrations'), path.join(here, '..', 'migrations')]) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('migrations directory not found');
}

/** Apply pending SQL migrations in filename order, each inside its own transaction. */
export async function migrate(log: (msg: string) => void = () => undefined): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock(727001)');
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const done = new Set((await client.query('SELECT version FROM schema_migrations')).rows.map((r) => r.version));
    const dir = migrationsDir();
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(file)) continue;
      const sql = readFileSync(path.join(dir, file), 'utf8');
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
      }
      applied.push(file);
      log(`applied migration ${file}`);
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(727001)').catch(() => undefined);
    client.release();
  }
  return applied;
}

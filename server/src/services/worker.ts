import { exec, q, q1, tx } from '../db.js';
import { config } from '../config.js';
import { flushEffects, runPeriodicChecks } from './alerts.js';
import { dispatchPending } from './notify.js';

/**
 * Background worker: runs inside the API process, independently of any browser session.
 * A PostgreSQL advisory lock makes the periodic checks single-flight even when several API
 * instances run side by side.
 */
export const workerState = { lastTickAt: null as Date | null, lastError: null as string | null, lastMaintenanceAt: null as Date | null };

export async function tickOnce(): Promise<number> {
  const effects = await tx(async (db) => {
    const lock = await q1<{ ok: boolean }>('SELECT pg_try_advisory_xact_lock(727002) AS ok', [], db);
    if (!lock?.ok) return [];
    return runPeriodicChecks(db);
  });
  await flushEffects(effects);
  workerState.lastTickAt = new Date();
  return effects.length;
}

let lastOpportunisticTick = 0;
/**
 * Serverless mode has no timers, so the periodic checks and the notification queue are driven
 * by incoming traffic instead: at most once a minute, piggy-backed on dashboard views and sensor
 * messages, plus the scheduled /cron/tick call. Between requests nothing runs.
 */
export async function maybeTick(minIntervalMs = 60_000): Promise<void> {
  if (Date.now() - lastOpportunisticTick < minIntervalMs) return;
  lastOpportunisticTick = Date.now();
  try {
    await tickOnce();
    await dispatchPending();
  } catch (err) {
    workerState.lastError = `opportunistic: ${(err as Error).message}`;
  }
}

/** Retention + partition housekeeping. Cheap enough to run hourly. */
export async function runMaintenance(log: (msg: string) => void = () => undefined) {
  const settings = await q<{ key: string; value: number }>(`SELECT key, value FROM system_settings WHERE org_id IS NULL AND key LIKE 'retention.%'`);
  const days = (key: string, def: number) => Number(settings.find((s) => s.key === key)?.value ?? def);
  await q('SELECT ensure_measurement_partitions(0, 3)');

  // Drop whole monthly partitions that are entirely older than the raw-data retention period.
  const rawDays = days('retention.raw_measurement_days', 400);
  const parts = await q<{ name: string }>(
    `SELECT c.relname AS name FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent
      WHERE p.relname = 'measurements' AND c.relname ~ '^measurements_[0-9]{4}_[0-9]{2}$'`);
  const cutoff = new Date(Date.now() - rawDays * 86400_000);
  for (const p of parts) {
    const [, y, m] = p.name.match(/^measurements_(\d{4})_(\d{2})$/)!;
    const partitionEnd = new Date(Date.UTC(Number(y), Number(m), 1)); // first day of the following month
    if (partitionEnd < cutoff) {
      await exec(`DROP TABLE IF EXISTS "${p.name}"`); // name is validated by the regular expression above
      log(`retention: dropped partition ${p.name}`);
    }
  }
  await exec(`DELETE FROM measurements_default WHERE recorded_at < now() - make_interval(days => $1)`, [rawDays]);
  await exec(`DELETE FROM rejected_measurements WHERE received_at < now() - make_interval(days => $1)`, [days('retention.rejected_days', 30)]);
  await exec(`DELETE FROM notifications WHERE created_at < now() - make_interval(days => $1)`, [days('retention.notification_days', 180)]);
  await exec(`DELETE FROM audit_logs WHERE occurred_at < now() - make_interval(days => $1)`, [days('retention.audit_days', 730)]);
  await exec(`DELETE FROM sessions WHERE expires_at < now() - interval '7 days' OR revoked_at < now() - interval '7 days'`);
  await exec(`DELETE FROM password_reset_tokens WHERE expires_at < now() - interval '1 day'`);
  await exec(`DELETE FROM device_connection_events WHERE occurred_at < now() - interval '180 days'`);
  workerState.lastMaintenanceAt = new Date();
}

export function startWorker(log: { info: (o: any, m?: string) => void; error: (o: any, m?: string) => void }) {
  let stopped = false;
  let busyTick = false;
  let busyDispatch = false;
  const guard = (name: string, fn: () => Promise<unknown>) => async () => {
    try {
      await fn();
      workerState.lastError = null;
    } catch (err) {
      workerState.lastError = `${name}: ${(err as Error).message}`;
      log.error({ err, job: name }, 'worker job failed');
    }
  };
  const tick = setInterval(async () => {
    if (busyTick || stopped) return;
    busyTick = true;
    await guard('checks', tickOnce)();
    busyTick = false;
  }, config.worker.intervalMs);
  const dispatch = setInterval(async () => {
    if (busyDispatch || stopped) return;
    busyDispatch = true;
    await guard('dispatch', () => dispatchPending())();
    busyDispatch = false;
  }, config.worker.dispatchIntervalMs);
  const maintenance = setInterval(guard('maintenance', () => runMaintenance((m) => log.info({}, m))), 3600_000);
  setTimeout(guard('maintenance', () => runMaintenance((m) => log.info({}, m))), 5000).unref();
  for (const t of [tick, dispatch, maintenance]) t.unref();
  log.info({ intervalMs: config.worker.intervalMs }, 'background worker started');
  return () => {
    stopped = true;
    for (const t of [tick, dispatch, maintenance]) clearInterval(t);
  };
}

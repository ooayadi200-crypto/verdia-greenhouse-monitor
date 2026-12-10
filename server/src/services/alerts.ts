import { exec, onCommit, q, q1, type Db, pool } from '../db.js';
import { publish } from '../bus.js';
import { farmOfGreenhouse, type AuthUser } from '../auth.js';
import { HttpError, notFound } from '../util.js';
import { notifyAlert, type NotifyKind } from './notify.js';

/**
 * Server-side alert engine.
 *  - evaluateThreshold(): called for every CURRENT measurement (never for late / out-of-order data).
 *  - runPeriodicChecks(): called by the background worker (offline devices, missing data,
 *    reminders, escalation). It runs whether or not anybody has the application open.
 * Alert-changing functions return "effects" (notifications to send); the caller flushes them
 * with flushEffects() once its database transaction has committed.
 */
export type Level = 'normal' | 'warn_low' | 'warn_high' | 'crit_low' | 'crit_high';
export interface Effect { alertId: string; kind: NotifyKind }

export interface ThresholdRow {
  id: string; warn_min: number | null; warn_max: number | null; crit_min: number | null; crit_max: number | null;
  delay_seconds: number; hysteresis: number; reminder_minutes: number; escalate_after_minutes: number; notify_channels: string[];
}

const dirOf = (l: Level | null | undefined) => (!l || l === 'normal' ? null : l.endsWith('high') ? 'high' : 'low');
const sevOf = (l: Level) => (l.startsWith('crit') ? 'critical' : 'warning');

/**
 * Classifies a value. Hysteresis only applies on the way back: once a level is active the value
 * must clear the limit by the hysteresis margin before the level is released, which stops alerts
 * flapping when a measurement hovers around a limit.
 */
export function computeLevel(v: number, t: ThresholdRow, cur: Level): Level {
  const h = t.hysteresis ?? 0;
  const holdHigh = cur === 'crit_high' || cur === 'warn_high';
  const holdLow = cur === 'crit_low' || cur === 'warn_low';
  if (t.crit_max != null && v > t.crit_max - (cur === 'crit_high' ? h : 0)) return 'crit_high';
  if (t.crit_min != null && v < t.crit_min + (cur === 'crit_low' ? h : 0)) return 'crit_low';
  if (t.warn_max != null && v > t.warn_max - (holdHigh ? h : 0)) return 'warn_high';
  if (t.warn_min != null && v < t.warn_min + (holdLow ? h : 0)) return 'warn_low';
  return 'normal';
}
function limitOf(l: Level, t: ThresholdRow): number | null {
  switch (l) {
    case 'crit_high': return t.crit_max ?? t.warn_max;
    case 'warn_high': return t.warn_max ?? t.crit_max;
    case 'crit_low': return t.crit_min ?? t.warn_min;
    case 'warn_low': return t.warn_min ?? t.crit_min;
    default: return null;
  }
}

/** Picks the threshold in force for a greenhouse + metric at a given instant (growth stage and day/night aware). */
export async function activeThreshold(db: Db, greenhouseId: string, metricKey: string, at: Date): Promise<ThresholdRow | undefined> {
  return q1<ThresholdRow>(
    `SELECT t.*
       FROM thresholds t
       JOIN greenhouses g ON g.id = t.greenhouse_id
       JOIN farms f ON f.id = g.farm_id
       CROSS JOIN LATERAL (SELECT ($3::timestamptz AT TIME ZONE f.timezone)::time AS lt) x
       CROSS JOIN LATERAL (SELECT CASE WHEN g.day_start <= g.day_end THEN x.lt >= g.day_start AND x.lt < g.day_end
                                       ELSE x.lt >= g.day_start OR x.lt < g.day_end END AS is_day) dn
      WHERE t.greenhouse_id = $1 AND t.metric_key = $2 AND t.enabled AND g.archived_at IS NULL
        AND (t.growth_stage IS NULL OR t.growth_stage = g.growth_stage)
        AND (t.profile = 'all' OR t.profile = CASE WHEN dn.is_day THEN 'day' ELSE 'night' END)
      ORDER BY (t.growth_stage IS NOT NULL) DESC, (t.profile <> 'all') DESC
      LIMIT 1`,
    [greenhouseId, metricKey, at], db);
}

interface OpenAlertInput {
  orgId: string; greenhouseId?: string | null; deviceId?: string | null; sensorId?: string | null;
  kind: string; metricKey?: string | null; severity: 'warning' | 'critical'; dedupeKey: string;
  value?: number | null; limit?: number | null; firstAbnormalAt?: Date | null;
  channels: string[]; reminderMinutes: number; escalateAfterMinutes: number;
}

/**
 * Opens an alert, or updates the existing unresolved one for the same condition (deduplication:
 * the partial unique index on dedupe_key guarantees a single active alert per condition).
 */
export async function openAlert(db: Db, a: OpenAlertInput): Promise<Effect[]> {
  const existing = await q1(`SELECT id, severity FROM alerts WHERE dedupe_key = $1 AND status <> 'resolved' FOR UPDATE`, [a.dedupeKey], db);
  if (existing) {
    await exec(
      `UPDATE alerts SET severity = $2, last_value = COALESCE($3, last_value), limit_value = COALESCE($4, limit_value),
              peak_value = CASE WHEN $3::float8 IS NULL THEN peak_value
                                WHEN kind = 'threshold_low' OR kind = 'low_battery' THEN LEAST(COALESCE(peak_value, $3), $3)
                                ELSE GREATEST(COALESCE(peak_value, $3), $3) END
        WHERE id = $1`, [existing.id, a.severity, a.value ?? null, a.limit ?? null], db);
    if (existing.severity !== a.severity) {
      await addEvent(db, existing.id, a.orgId, 'severity_changed', null, { from: existing.severity, to: a.severity, value: a.value });
      announce(db, a.orgId, a.greenhouseId, existing.id, 'updated');
      // Only a worsening condition deserves a fresh notification.
      return a.severity === 'critical' ? [{ alertId: existing.id, kind: 'alert' }] : [];
    }
    return [];
  }
  const row = await q1<{ id: string }>(
    `INSERT INTO alerts (org_id, greenhouse_id, device_id, sensor_id, kind, metric_key, severity, dedupe_key, trigger_value,
                         peak_value, last_value, limit_value, first_abnormal_at, notify_channels, reminder_minutes, escalate_after_minutes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$9,$10,$11,$12,$13,$14)
     ON CONFLICT (dedupe_key) WHERE status <> 'resolved' DO NOTHING
     RETURNING id`,
    [a.orgId, a.greenhouseId ?? null, a.deviceId ?? null, a.sensorId ?? null, a.kind, a.metricKey ?? null, a.severity, a.dedupeKey,
     a.value ?? null, a.limit ?? null, a.firstAbnormalAt ?? null, a.channels, a.reminderMinutes, a.escalateAfterMinutes], db);
  if (!row) return []; // lost a race with a concurrent identical alert: nothing to do
  await addEvent(db, row.id, a.orgId, 'opened', null, { severity: a.severity, value: a.value, limit: a.limit });
  announce(db, a.orgId, a.greenhouseId, row.id, 'opened');
  return [{ alertId: row.id, kind: 'alert' }];
}

/** Automatic recovery: resolves the active alerts matching the given dedupe keys. */
export async function resolveByKeys(db: Db, keys: string[], value?: number | null): Promise<Effect[]> {
  if (keys.length === 0) return [];
  const rows = await q<{ id: string; org_id: string; greenhouse_id: string | null }>(
    `UPDATE alerts SET status = 'resolved', resolved_at = now(), resolution = 'auto', last_value = COALESCE($2, last_value)
      WHERE dedupe_key = ANY($1::text[]) AND status <> 'resolved'
      RETURNING id, org_id, greenhouse_id`, [keys, value ?? null], db);
  const effects: Effect[] = [];
  for (const r of rows) {
    await addEvent(db, r.id, r.org_id, 'recovered', null, { value });
    announce(db, r.org_id, r.greenhouse_id, r.id, 'resolved');
    effects.push({ alertId: r.id, kind: 'recovery' });
  }
  return effects;
}

async function addEvent(db: Db, alertId: string, orgId: string, type: string, userId: string | null, data: Record<string, unknown>) {
  await exec('INSERT INTO alert_events (alert_id, org_id, type, user_id, data) VALUES ($1,$2,$3,$4,$5)',
    [alertId, orgId, type, userId, JSON.stringify(data)], db);
}
/** Tells connected browsers about an alert change - only once the change is committed. */
function announce(db: Db, orgId: string, greenhouseId: string | null | undefined, alertId: string, change: string) {
  onCommit(db, async () =>
    publish({ type: 'alert', orgId, farmId: await farmOfGreenhouse(greenhouseId), alertId, greenhouseId: greenhouseId ?? null, change }));
}

export interface SensorRef { id: string; org_id: string; greenhouse_id: string | null; device_id: string | null; metric_key: string }

/** Threshold evaluation for one current measurement. Must run inside a transaction (row lock on the sensor state). */
export async function evaluateThreshold(db: Db, s: SensorRef, value: number, at: Date): Promise<Effect[]> {
  const keys = { high: `thr:${s.id}:high`, low: `thr:${s.id}:low` };
  const thr = s.greenhouse_id ? await activeThreshold(db, s.greenhouse_id, s.metric_key, at) : undefined;

  await exec('INSERT INTO sensor_alert_state (sensor_id) VALUES ($1) ON CONFLICT DO NOTHING', [s.id], db);
  const state = (await q1('SELECT * FROM sensor_alert_state WHERE sensor_id = $1 FOR UPDATE', [s.id], db))!;
  const cur = state.level as Level;
  const setState = (level: Level, pendingLevel: Level | null, pendingSince: Date | null) =>
    exec('UPDATE sensor_alert_state SET level = $2, pending_level = $3, pending_since = $4, updated_at = now() WHERE sensor_id = $1',
      [s.id, level, pendingLevel, pendingSince], db);

  // Threshold removed, disabled or greenhouse unassigned: nothing can be abnormal any more.
  if (!thr) {
    if (cur === 'normal' && !state.pending_level) return [];
    await setState('normal', null, null);
    return resolveByKeys(db, [keys.high, keys.low], value);
  }

  const next = computeLevel(value, thr, cur);
  const base = {
    orgId: s.org_id, greenhouseId: s.greenhouse_id, deviceId: s.device_id, sensorId: s.id, metricKey: s.metric_key,
    channels: thr.notify_channels, reminderMinutes: thr.reminder_minutes, escalateAfterMinutes: thr.escalate_after_minutes,
  };
  const alertFor = (level: Level, firstAbnormalAt: Date | null): OpenAlertInput => ({
    ...base, kind: dirOf(level) === 'high' ? 'threshold_high' : 'threshold_low', severity: sevOf(level),
    dedupeKey: keys[dirOf(level)!], value, limit: limitOf(level, thr), firstAbnormalAt,
  });

  if (next === cur) {
    if (state.pending_level) await setState(cur, null, null);
    if (cur !== 'normal') {
      // Still abnormal: keep the running alert's figures fresh (no new alert, no new notification).
      await exec(
        `UPDATE alerts SET last_value = $2,
                peak_value = CASE WHEN kind = 'threshold_low' THEN LEAST(COALESCE(peak_value, $2), $2) ELSE GREATEST(COALESCE(peak_value, $2), $2) END
          WHERE dedupe_key = $1 AND status <> 'resolved'`, [keys[dirOf(cur)!], value], db);
    }
    return [];
  }

  if (next === 'normal') {
    await setState('normal', null, null);
    return resolveByKeys(db, [keys.high, keys.low], value);
  }

  // Same direction, different severity (warning ⇄ critical): apply immediately.
  if (dirOf(next) === dirOf(cur)) {
    await setState(next, null, null);
    return openAlert(db, alertFor(next, null));
  }

  // A new abnormal condition (from normal, or from the opposite side): honour the alert delay.
  const effects: Effect[] = cur !== 'normal' ? await resolveByKeys(db, [keys[dirOf(cur)!]], value) : [];
  const sameDirPending = state.pending_level && dirOf(state.pending_level) === dirOf(next);
  const pendingSince: Date = sameDirPending && state.pending_since ? new Date(state.pending_since) : at;
  if (at.getTime() - pendingSince.getTime() >= thr.delay_seconds * 1000) {
    await setState(next, null, null);
    effects.push(...(await openAlert(db, alertFor(next, pendingSince))));
  } else {
    await setState('normal', next, pendingSince);
  }
  return effects;
}

interface RuleRow {
  enabled: boolean; severity: 'warning' | 'critical'; params: Record<string, any>;
  reminder_minutes: number; escalate_after_minutes: number; notify_channels: string[];
}
export async function getRule(db: Db, orgId: string, kind: string): Promise<RuleRow | undefined> {
  return q1<RuleRow>('SELECT * FROM alert_rules WHERE org_id = $1 AND kind = $2', [orgId, kind], db);
}

interface DeviceRef { id: string; org_id: string; greenhouse_id: string | null }

export async function evaluateBattery(db: Db, device: DeviceRef, pct: number): Promise<Effect[]> {
  const rule = await getRule(db, device.org_id, 'low_battery');
  const key = `battery:${device.id}`;
  if (!rule?.enabled) return resolveByKeys(db, [key], pct);
  const warn = Number(rule.params.warn_pct ?? 20);
  const crit = Number(rule.params.crit_pct ?? 10);
  const hyst = Number(rule.params.hysteresis ?? 5);
  const severity = pct <= crit ? 'critical' : pct <= warn ? 'warning' : null;
  if (!severity) return pct >= warn + hyst ? resolveByKeys(db, [key], pct) : [];
  return openAlert(db, {
    orgId: device.org_id, greenhouseId: device.greenhouse_id, deviceId: device.id, kind: 'low_battery', metricKey: 'battery',
    severity, dedupeKey: key, value: pct, limit: severity === 'critical' ? crit : warn,
    channels: rule.notify_channels, reminderMinutes: rule.reminder_minutes, escalateAfterMinutes: rule.escalate_after_minutes,
  });
}

/** Called after a reading was rejected: raises "invalid sensor data" once rejections pile up. */
export async function evaluateInvalidData(db: Db, device: DeviceRef, metricKey: string | null): Promise<Effect[]> {
  const rule = await getRule(db, device.org_id, 'invalid_data');
  if (!rule?.enabled) return [];
  const recent = await q1<{ c: number }>(
    `SELECT count(*)::int AS c FROM rejected_measurements
      WHERE device_id = $1 AND metric_key IS NOT DISTINCT FROM $2 AND received_at > now() - make_interval(mins => $3)`,
    [device.id, metricKey, Number(rule.params.window_minutes ?? 10)], db);
  if ((recent?.c ?? 0) < Number(rule.params.count ?? 3)) return [];
  return openAlert(db, {
    orgId: device.org_id, greenhouseId: device.greenhouse_id, deviceId: device.id, kind: 'invalid_data', metricKey,
    severity: rule.severity, dedupeKey: `invalid:${device.id}:${metricKey ?? '-'}`,
    channels: rule.notify_channels, reminderMinutes: rule.reminder_minutes, escalateAfterMinutes: rule.escalate_after_minutes,
  });
}

/** Time-driven checks. Idempotent; guarded by an advisory lock so only one instance runs them at a time. */
export async function runPeriodicChecks(db: Db): Promise<Effect[]> {
  const effects: Effect[] = [];

  // 1. Devices that stopped reporting → offline (+ alert when the rule is enabled).
  const wentOffline = await q(
    `UPDATE devices d SET is_online = false, updated_at = now()
       FROM (SELECT d2.id, r.enabled, r.severity, r.reminder_minutes, r.escalate_after_minutes, r.notify_channels
               FROM devices d2
               LEFT JOIN alert_rules r ON r.org_id = d2.org_id AND r.kind = 'device_offline'
              WHERE d2.is_online
                AND d2.last_seen_at < now() - make_interval(secs => GREATEST(
                      d2.report_interval_s * COALESCE((r.params->>'missed_intervals')::int, 3),
                      COALESCE((r.params->>'min_seconds')::int, 120)))) x
      WHERE d.id = x.id
      RETURNING d.id, d.org_id, d.greenhouse_id, d.status, d.archived_at, x.enabled, x.severity, x.reminder_minutes,
                x.escalate_after_minutes, x.notify_channels`, [], db);
  for (const d of wentOffline) {
    await exec(`INSERT INTO device_connection_events (org_id, device_id, event, reason) VALUES ($1,$2,'offline','no data received')`,
      [d.org_id, d.id], db);
    onCommit(db, async () => publish({ type: 'device', orgId: d.org_id, farmId: await farmOfGreenhouse(d.greenhouse_id), deviceId: d.id, online: false }));
    if (d.enabled && d.status === 'active' && !d.archived_at) {
      effects.push(...(await openAlert(db, {
        orgId: d.org_id, greenhouseId: d.greenhouse_id, deviceId: d.id, kind: 'device_offline', severity: d.severity,
        dedupeKey: `offline:${d.id}`, channels: d.notify_channels, reminderMinutes: d.reminder_minutes,
        escalateAfterMinutes: d.escalate_after_minutes,
      })));
    }
  }

  // 2. A sensor silent while its device is still talking → missing measurements.
  const silent = await q(
    `SELECT s.id, s.org_id, s.greenhouse_id, s.device_id, s.metric_key, r.severity, r.reminder_minutes, r.escalate_after_minutes, r.notify_channels
       FROM sensors s
       JOIN devices d ON d.id = s.device_id
       JOIN metric_types m ON m.key = s.metric_key AND NOT m.is_diagnostic
       JOIN alert_rules r ON r.org_id = s.org_id AND r.kind = 'missing_data' AND r.enabled
      WHERE s.is_active AND NOT s.is_derived AND d.is_online AND d.status = 'active' AND d.archived_at IS NULL
        AND s.last_received_at IS NOT NULL
        AND s.last_received_at < now() - make_interval(secs => GREATEST(
              d.report_interval_s * COALESCE((r.params->>'missed_intervals')::int, 5),
              COALESCE((r.params->>'min_seconds')::int, 300)))
        -- ...and the node itself has been heard from well after that sensor's last reading
        AND d.last_seen_at > s.last_received_at + make_interval(secs => GREATEST(
              d.report_interval_s * COALESCE((r.params->>'missed_intervals')::int, 5),
              COALESCE((r.params->>'min_seconds')::int, 300)))
        AND NOT EXISTS (SELECT 1 FROM alerts a WHERE a.dedupe_key = 'missing:' || s.id AND a.status <> 'resolved')`, [], db);
  for (const s of silent) {
    effects.push(...(await openAlert(db, {
      orgId: s.org_id, greenhouseId: s.greenhouse_id, deviceId: s.device_id, sensorId: s.id, kind: 'missing_data',
      metricKey: s.metric_key, severity: s.severity, dedupeKey: `missing:${s.id}`, channels: s.notify_channels,
      reminderMinutes: s.reminder_minutes, escalateAfterMinutes: s.escalate_after_minutes,
    })));
  }

  // 3. Reminders for alerts nobody acknowledged (capped, so an ignored alert cannot flood anyone).
  const reminders = await q<{ id: string; org_id: string; reminder_count: number }>(
    `UPDATE alerts SET reminder_count = reminder_count + 1, last_notified_at = now()
      WHERE status = 'open' AND reminder_minutes > 0 AND reminder_count < 20
        AND COALESCE(last_notified_at, opened_at) < now() - make_interval(mins => reminder_minutes)
      RETURNING id, org_id, reminder_count`, [], db);
  for (const a of reminders) {
    await addEvent(db, a.id, a.org_id, 'reminder', null, { count: a.reminder_count });
    effects.push({ alertId: a.id, kind: 'reminder' });
  }

  // 4. Escalation: still unacknowledged after the configured time → managers and administrators.
  const escalated = await q<{ id: string; org_id: string; greenhouse_id: string | null }>(
    `UPDATE alerts SET escalated_at = now()
      WHERE status = 'open' AND escalate_after_minutes > 0 AND escalated_at IS NULL
        AND opened_at < now() - make_interval(mins => escalate_after_minutes)
      RETURNING id, org_id, greenhouse_id`, [], db);
  for (const a of escalated) {
    await addEvent(db, a.id, a.org_id, 'escalated', null, {});
    announce(db, a.org_id, a.greenhouse_id, a.id, 'escalated');
    effects.push({ alertId: a.id, kind: 'escalation' });
  }
  return effects;
}

export async function flushEffects(effects: Effect[]) {
  for (const e of effects) {
    try {
      await notifyAlert(e.alertId, e.kind);
    } catch (err) {
      console.error('[alerts] failed to create notifications', (err as Error).message);
    }
  }
}

// ───────────────────────── User actions ─────────────────────────
async function loadAlertFor(user: AuthUser, alertId: string) {
  const a = await q1(
    `SELECT a.* FROM alerts a LEFT JOIN greenhouses g ON g.id = a.greenhouse_id
      WHERE a.id = $1 AND a.org_id = $2
        AND ($3::uuid[] IS NULL OR g.farm_id = ANY($3::uuid[]))`, [alertId, user.orgId, user.farmIds]);
  if (!a) throw notFound('Alert');
  return a;
}

export async function acknowledgeAlert(user: AuthUser, alertId: string, note?: string) {
  const a = await loadAlertFor(user, alertId);
  if (a.status !== 'open') throw new HttpError(409, 'invalid_state', `Alert is already ${a.status}`);
  await exec(`UPDATE alerts SET status = 'acknowledged', acknowledged_at = now(), acknowledged_by = $2, ack_note = $3 WHERE id = $1 AND status = 'open'`,
    [alertId, user.id, note ?? null]);
  await addEvent(pool, alertId, user.orgId, 'acknowledged', user.id, { note });
  announce(pool, user.orgId, a.greenhouse_id, alertId, 'acknowledged');
}

export async function resolveAlert(user: AuthUser, alertId: string, note?: string) {
  const a = await loadAlertFor(user, alertId);
  if (a.status === 'resolved') throw new HttpError(409, 'invalid_state', 'Alert is already resolved');
  await exec(`UPDATE alerts SET status = 'resolved', resolved_at = now(), resolved_by = $2, resolution = 'manual', resolution_note = $3
               WHERE id = $1 AND status <> 'resolved'`, [alertId, user.id, note ?? null]);
  await addEvent(pool, alertId, user.orgId, 'resolved', user.id, { note });
  announce(pool, user.orgId, a.greenhouse_id, alertId, 'resolved');
}

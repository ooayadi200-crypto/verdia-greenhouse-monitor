import { q, q1 } from '../db.js';
import type { AuthUser } from '../auth.js';
import { badRequest } from '../util.js';

// Every query here is scoped by organisation AND by the user's assigned farms.

export type GreenhouseStatus = 'critical' | 'warning' | 'offline' | 'no_data' | 'normal';

export async function listGreenhouses(user: AuthUser, opts: { farmId?: string; id?: string; includeArchived?: boolean } = {}) {
  const rows = await q(
    `SELECT g.id, g.farm_id, g.name, g.location, g.length_m, g.width_m, g.height_m, g.crop_id, g.growth_stage,
            g.day_start::text AS day_start, g.day_end::text AS day_end, g.notes, g.archived_at, g.created_at,
            f.name AS farm_name, f.timezone AS farm_timezone, c.name AS crop_name, c.growth_stages AS crop_stages,
            (SELECT count(*)::int FROM alerts a WHERE a.greenhouse_id = g.id AND a.status <> 'resolved' AND a.severity = 'critical') AS critical_alerts,
            (SELECT count(*)::int FROM alerts a WHERE a.greenhouse_id = g.id AND a.status <> 'resolved' AND a.severity = 'warning') AS warning_alerts,
            (SELECT count(*)::int FROM devices d WHERE d.greenhouse_id = g.id AND d.archived_at IS NULL) AS devices,
            (SELECT count(*)::int FROM devices d WHERE d.greenhouse_id = g.id AND d.archived_at IS NULL AND d.is_online) AS devices_online,
            (SELECT max(s.last_received_at) FROM sensors s WHERE s.greenhouse_id = g.id) AS last_data_at,
            COALESCE((SELECT jsonb_agg(jsonb_build_object(
                        'sensorId', s.id, 'name', s.name, 'metric', s.metric_key, 'value', s.last_value, 'at', s.last_recorded_at,
                        'quality', s.last_quality, 'level', COALESCE(st.level, 'normal'), 'derived', s.is_derived,
                        'deviceId', s.device_id) ORDER BY m.sort_order, s.name)
                 FROM sensors s JOIN metric_types m ON m.key = s.metric_key
                 LEFT JOIN sensor_alert_state st ON st.sensor_id = s.id
                WHERE s.greenhouse_id = g.id AND s.is_active), '[]'::jsonb) AS readings
       FROM greenhouses g
       JOIN farms f ON f.id = g.farm_id
       LEFT JOIN crops c ON c.id = g.crop_id
      WHERE g.org_id = $1 AND ($2::uuid[] IS NULL OR g.farm_id = ANY($2::uuid[]))
        AND ($3::uuid IS NULL OR g.farm_id = $3) AND ($4::uuid IS NULL OR g.id = $4)
        AND ($5::boolean OR (g.archived_at IS NULL AND f.archived_at IS NULL))
      ORDER BY f.name, g.name`,
    [user.orgId, user.farmIds, opts.farmId ?? null, opts.id ?? null, Boolean(opts.includeArchived)]);
  // Attach the limits in force right now (growth stage + day/night aware) to every reading, in one query.
  const limits = rows.length === 0 ? [] : await q(
    `SELECT DISTINCT ON (t.greenhouse_id, t.metric_key) t.greenhouse_id, t.metric_key, t.warn_min, t.warn_max, t.crit_min, t.crit_max
       FROM thresholds t
       JOIN greenhouses g ON g.id = t.greenhouse_id
       JOIN farms f ON f.id = g.farm_id
       CROSS JOIN LATERAL (SELECT (now() AT TIME ZONE f.timezone)::time AS lt) x
       CROSS JOIN LATERAL (SELECT CASE WHEN g.day_start <= g.day_end THEN x.lt >= g.day_start AND x.lt < g.day_end
                                       ELSE x.lt >= g.day_start OR x.lt < g.day_end END AS is_day) dn
      WHERE t.greenhouse_id = ANY($1::uuid[]) AND t.enabled
        AND (t.growth_stage IS NULL OR t.growth_stage = g.growth_stage)
        AND (t.profile = 'all' OR t.profile = CASE WHEN dn.is_day THEN 'day' ELSE 'night' END)
      ORDER BY t.greenhouse_id, t.metric_key, (t.growth_stage IS NOT NULL) DESC, (t.profile <> 'all') DESC`,
    [rows.map((g) => g.id)]);
  const limitMap = new Map(limits.map((l) => [`${l.greenhouse_id}:${l.metric_key}`, { warnMin: l.warn_min, warnMax: l.warn_max, critMin: l.crit_min, critMax: l.crit_max }]));
  return rows.map((g) => ({
    ...g,
    readings: g.readings.map((r: any) => ({ ...r, limits: limitMap.get(`${g.id}:${r.metric}`) ?? null })),
    status: statusOf(g),
  }));
}

function statusOf(g: any): GreenhouseStatus {
  const levels: string[] = g.readings.map((r: any) => r.level);
  if (g.critical_alerts > 0 || levels.some((l) => l.startsWith('crit'))) return 'critical';
  if (g.warning_alerts > 0 || levels.some((l) => l.startsWith('warn'))) return 'warning';
  // Never received anything (new greenhouse, or nodes registered but not yet switched on).
  if (g.readings.every((r: any) => r.value === null)) return 'no_data';
  if (g.devices > 0 && g.devices_online === 0) return 'offline';
  return 'normal';
}

export async function dashboard(user: AuthUser) {
  const greenhouses = await listGreenhouses(user);
  const scope = [user.orgId, user.farmIds];
  const farms = await q1<{ c: number }>(
    `SELECT count(*)::int AS c FROM farms WHERE org_id = $1 AND archived_at IS NULL AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[]))`, scope);
  const devices = await q1<{ total: number; online: number }>(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE d.is_online)::int AS online
       FROM devices d LEFT JOIN greenhouses g ON g.id = d.greenhouse_id
      WHERE d.org_id = $1 AND d.archived_at IS NULL AND d.status = 'active'
        AND ($2::uuid[] IS NULL OR g.farm_id = ANY($2::uuid[]))`, scope);
  const sensors = await q1<{ total: number; connected: number; last_sync: string | null }>(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE s.is_derived OR d.is_online)::int AS connected,
            max(s.last_received_at) AS last_sync
       FROM sensors s LEFT JOIN devices d ON d.id = s.device_id LEFT JOIN greenhouses g ON g.id = s.greenhouse_id
      WHERE s.org_id = $1 AND s.is_active AND NOT s.is_derived AND (d.id IS NULL OR (d.archived_at IS NULL AND d.status = 'active'))
        AND ($2::uuid[] IS NULL OR g.farm_id = ANY($2::uuid[]))`, scope);
  const alerts = await q1<{ critical: number; warning: number; unacknowledged: number }>(
    `SELECT count(*) FILTER (WHERE a.severity = 'critical')::int AS critical,
            count(*) FILTER (WHERE a.severity = 'warning')::int AS warning,
            count(*) FILTER (WHERE a.status = 'open')::int AS unacknowledged
       FROM alerts a LEFT JOIN greenhouses g ON g.id = a.greenhouse_id
      WHERE a.org_id = $1 AND a.status <> 'resolved'
        AND ($2::uuid[] IS NULL OR g.farm_id = ANY($2::uuid[]))`, scope);
  const activity = await q(
    `SELECT e.id, e.type, e.occurred_at, e.data, a.id AS alert_id, a.kind, a.severity, a.metric_key,
            g.name AS greenhouse_name, d.name AS device_name, u.full_name AS user_name
       FROM alert_events e
       JOIN alerts a ON a.id = e.alert_id
       LEFT JOIN greenhouses g ON g.id = a.greenhouse_id
       LEFT JOIN devices d ON d.id = a.device_id
       LEFT JOIN users u ON u.id = e.user_id
      WHERE e.org_id = $1 AND ($2::uuid[] IS NULL OR g.farm_id = ANY($2::uuid[]))
      ORDER BY e.occurred_at DESC LIMIT 15`, scope);
  const count = (s: GreenhouseStatus) => greenhouses.filter((g) => g.status === s).length;
  return {
    generatedAt: new Date().toISOString(),
    totals: {
      farms: farms?.c ?? 0,
      greenhouses: greenhouses.length,
      greenhousesNormal: count('normal'),
      greenhousesAbnormal: count('critical') + count('warning'),
      greenhousesCritical: count('critical'),
      greenhousesWarning: count('warning'),
      greenhousesOffline: count('offline') + count('no_data'),
      criticalAlerts: alerts?.critical ?? 0,
      warningAlerts: alerts?.warning ?? 0,
      unacknowledgedAlerts: alerts?.unacknowledged ?? 0,
      devicesOnline: devices?.online ?? 0,
      devicesOffline: (devices?.total ?? 0) - (devices?.online ?? 0),
      sensorsConnected: sensors?.connected ?? 0,
      sensorsDisconnected: (sensors?.total ?? 0) - (sensors?.connected ?? 0),
    },
    lastSyncAt: sensors?.last_sync ?? null,
    greenhouses,
    activity,
  };
}

// ───────────────────────── Time series ─────────────────────────
export interface Range { from: Date; to: Date }

export function parseRange(fromRaw: unknown, toRaw: unknown, maxDays = 800): Range {
  const to = toRaw ? new Date(String(toRaw)) : new Date();
  const from = fromRaw ? new Date(String(fromRaw)) : new Date(to.getTime() - 24 * 3600_000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw badRequest('invalid_range', 'Invalid date range');
  if (from >= to) throw badRequest('invalid_range', 'The start date must be before the end date');
  if (to.getTime() - from.getTime() > maxDays * 86400_000) throw badRequest('invalid_range', `Range is limited to ${maxDays} days`);
  return { from, to };
}

async function sensorsInScope(user: AuthUser, greenhouseIds: string[], metric: string) {
  return q(
    `SELECT s.id, s.name, s.metric_key, s.is_derived, s.greenhouse_id, s.created_at, g.name AS greenhouse_name, f.name AS farm_name,
            f.timezone, g.growth_stage, g.day_start::text AS day_start, g.day_end::text AS day_end,
            COALESCE(d.report_interval_s, 60) AS report_interval_s, m.unit, m.decimals
       FROM sensors s
       JOIN greenhouses g ON g.id = s.greenhouse_id
       JOIN farms f ON f.id = g.farm_id
       JOIN metric_types m ON m.key = s.metric_key
       LEFT JOIN devices d ON d.id = s.device_id
      WHERE s.org_id = $1 AND ($2::uuid[] IS NULL OR g.farm_id = ANY($2::uuid[]))
        AND s.greenhouse_id = ANY($3::uuid[]) AND s.metric_key = $4
      ORDER BY f.name, g.name, s.name`,
    [user.orgId, user.farmIds, greenhouseIds, metric]);
}

/** Bucketed series for charts. Short ranges read raw data, long ranges read the hourly roll-up. */
export async function series(user: AuthUser, greenhouseIds: string[], metric: string, range: Range) {
  const sensors = await sensorsInScope(user, greenhouseIds, metric);
  if (sensors.length === 0) return { bucketSeconds: 0, source: 'none', series: [] };
  const spanS = (range.to.getTime() - range.from.getTime()) / 1000;
  const useRaw = spanS <= 3 * 86400;
  const bucket = useRaw ? Math.max(60, Math.ceil(spanS / 360 / 60) * 60) : Math.max(3600, Math.ceil(spanS / 360 / 3600) * 3600);
  const ids = sensors.map((s) => s.id);
  const rows = useRaw
    ? await q(
        `SELECT sensor_id, date_bin(make_interval(secs => $4), recorded_at, $2::timestamptz) AS t,
                avg(value)::float8 AS avg, min(value)::float8 AS min, max(value)::float8 AS max
           FROM measurements WHERE sensor_id = ANY($1::uuid[]) AND recorded_at >= $2 AND recorded_at < $3
          GROUP BY 1, 2 ORDER BY 2`, [ids, range.from, range.to, bucket])
    : await q(
        `SELECT sensor_id, date_bin(make_interval(secs => $4), bucket, $2::timestamptz) AS t,
                (sum(sum_value) / NULLIF(sum(n), 0))::float8 AS avg, min(min_value)::float8 AS min, max(max_value)::float8 AS max
           FROM measurement_hourly WHERE sensor_id = ANY($1::uuid[]) AND bucket >= date_trunc('hour', $2::timestamptz) AND bucket < $3
          GROUP BY 1, 2 ORDER BY 2`, [ids, range.from, range.to, bucket]);
  return {
    bucketSeconds: bucket,
    source: useRaw ? 'raw' : 'hourly',
    series: sensors.map((s) => ({
      sensorId: s.id, sensorName: s.name, greenhouseId: s.greenhouse_id, greenhouseName: s.greenhouse_name, farmName: s.farm_name,
      metric: s.metric_key, unit: s.unit, decimals: s.decimals,
      points: rows.filter((r) => r.sensor_id === s.id).map((r) => ({ t: r.t, avg: r.avg, min: r.min, max: r.max })),
    })),
  };
}

/** The day and night limits in force for a greenhouse + metric (most specific threshold wins). */
async function effectiveLimits(greenhouseId: string, metric: string, growthStage: string | null) {
  const rows = await q(
    `SELECT * FROM thresholds WHERE greenhouse_id = $1 AND metric_key = $2 AND enabled
        AND (growth_stage IS NULL OR growth_stage = $3)
      ORDER BY (growth_stage IS NOT NULL) DESC, (profile <> 'all') DESC`, [greenhouseId, metric, growthStage]);
  const pick = (profile: 'day' | 'night') => rows.find((r) => r.profile === profile || r.profile === 'all') ?? null;
  return { day: pick('day'), night: pick('night') };
}

/**
 * Statistics per sensor: min / max / average, time spent outside the acceptable and critical
 * limits, and data availability. "Time outside limits" weights each measurement by the time
 * until the next one (capped, so gaps in the data are not counted as either inside or outside).
 */
export async function statistics(user: AuthUser, greenhouseIds: string[], metric: string, range: Range) {
  const sensors = await sensorsInScope(user, greenhouseIds, metric);
  const spanDays = (range.to.getTime() - range.from.getTime()) / 86400_000;
  const out = [];
  for (const s of sensors) {
    const agg = await q1(
      `SELECT sum(n)::int AS n, (sum(sum_value) / NULLIF(sum(n), 0))::float8 AS avg, min(min_value)::float8 AS min, max(max_value)::float8 AS max
         FROM measurement_hourly WHERE sensor_id = $1 AND bucket >= date_trunc('hour', $2::timestamptz) AND bucket < $3`,
      [s.id, range.from, range.to]);
    const limits = await effectiveLimits(s.greenhouse_id, metric, s.growth_stage);
    let outside: any = null;
    if ((limits.day || limits.night) && spanDays <= 92) {
      const cap = Math.max(s.report_interval_s * 3, 900);
      const L = (t: any, k: string) => (t ? t[k] : null);
      outside = await q1(
        `WITH raw AS (
           SELECT value, recorded_at, lead(recorded_at) OVER (ORDER BY recorded_at) AS next_at
             FROM measurements WHERE sensor_id = $1 AND recorded_at >= $2 AND recorded_at < $3
         ), m AS (
           -- The last reading has no successor: its duration is unknown and is left out (LEAST() would ignore the NULL).
           SELECT value, recorded_at,
                  CASE WHEN next_at IS NULL THEN NULL ELSE LEAST(EXTRACT(EPOCH FROM next_at - recorded_at), $4)::float8 END AS dur
             FROM raw
         ), c AS (
           SELECT m.*, CASE WHEN $5::time <= $6::time THEN lt >= $5::time AND lt < $6::time ELSE lt >= $5::time OR lt < $6::time END AS is_day
             FROM m CROSS JOIN LATERAL (SELECT (m.recorded_at AT TIME ZONE $7)::time AS lt) x
         ), e AS (
           SELECT dur, value,
                  CASE WHEN is_day THEN $8::float8  ELSE $12::float8 END AS wmin, CASE WHEN is_day THEN $9::float8  ELSE $13::float8 END AS wmax,
                  CASE WHEN is_day THEN $10::float8 ELSE $14::float8 END AS cmin, CASE WHEN is_day THEN $11::float8 ELSE $15::float8 END AS cmax
             FROM c WHERE dur IS NOT NULL
         )
         SELECT COALESCE(sum(dur), 0)::float8 AS observed_s,
                COALESCE(sum(dur) FILTER (WHERE value < wmin OR value > wmax OR value < cmin OR value > cmax), 0)::float8 AS outside_s,
                COALESCE(sum(dur) FILTER (WHERE value < cmin OR value > cmax), 0)::float8 AS critical_s
           FROM e`,
        [s.id, range.from, range.to, cap, s.day_start, s.day_end, s.timezone,
         L(limits.day, 'warn_min'), L(limits.day, 'warn_max'), L(limits.day, 'crit_min'), L(limits.day, 'crit_max'),
         L(limits.night, 'warn_min'), L(limits.night, 'warn_max'), L(limits.night, 'crit_min'), L(limits.night, 'crit_max')]);
    }
    // Availability: readings received versus readings expected at the device's reporting interval.
    const start = new Date(Math.max(range.from.getTime(), new Date(s.created_at).getTime()));
    const end = new Date(Math.min(range.to.getTime(), Date.now()));
    const expected = s.is_derived ? null : Math.max(1, Math.floor((end.getTime() - start.getTime()) / 1000 / s.report_interval_s));
    out.push({
      sensorId: s.id, sensorName: s.name, greenhouseId: s.greenhouse_id, greenhouseName: s.greenhouse_name, farmName: s.farm_name,
      metric, unit: s.unit, decimals: s.decimals, count: agg?.n ?? 0, avg: agg?.avg ?? null, min: agg?.min ?? null, max: agg?.max ?? null,
      limits: limits.day ?? limits.night
        ? { warnMin: (limits.day ?? limits.night).warn_min, warnMax: (limits.day ?? limits.night).warn_max,
            critMin: (limits.day ?? limits.night).crit_min, critMax: (limits.day ?? limits.night).crit_max }
        : null,
      observedSeconds: outside?.observed_s ?? null,
      outsideSeconds: outside?.outside_s ?? null,
      criticalSeconds: outside?.critical_s ?? null,
      outsidePct: outside && outside.observed_s > 0 ? (outside.outside_s / outside.observed_s) * 100 : null,
      availabilityPct: expected && end > start ? Math.min(100, ((agg?.n ?? 0) / expected) * 100) : null,
    });
  }
  return out;
}

/** Daily / weekly / monthly summaries, in the farm's own time zone. */
export async function periodSummary(user: AuthUser, greenhouseIds: string[], metric: string, range: Range, period: 'day' | 'week' | 'month') {
  const sensors = await sensorsInScope(user, greenhouseIds, metric);
  const out = [];
  for (const s of sensors) {
    const rows = await q(
      `SELECT to_char(date_trunc($4, bucket AT TIME ZONE $5), 'YYYY-MM-DD') AS period,
              sum(n)::int AS count, (sum(sum_value) / NULLIF(sum(n), 0))::float8 AS avg, min(min_value)::float8 AS min, max(max_value)::float8 AS max
         FROM measurement_hourly WHERE sensor_id = $1 AND bucket >= date_trunc('hour', $2::timestamptz) AND bucket < $3
        GROUP BY 1 ORDER BY 1`, [s.id, range.from, range.to, period, s.timezone]);
    out.push({ sensorId: s.id, sensorName: s.name, greenhouseName: s.greenhouse_name, farmName: s.farm_name, unit: s.unit, decimals: s.decimals, rows });
  }
  return out;
}

export async function alertStatistics(user: AuthUser, greenhouseIds: string[] | null, range: Range) {
  const params = [user.orgId, user.farmIds, greenhouseIds, range.from, range.to];
  const where = `a.org_id = $1 AND ($2::uuid[] IS NULL OR g.farm_id = ANY($2::uuid[]))
                 AND ($3::uuid[] IS NULL OR a.greenhouse_id = ANY($3::uuid[])) AND a.opened_at >= $4 AND a.opened_at < $5`;
  const from = `FROM alerts a LEFT JOIN greenhouses g ON g.id = a.greenhouse_id`;
  const totals = await q1(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE a.severity = 'critical')::int AS critical,
            count(*) FILTER (WHERE a.severity = 'warning')::int AS warning,
            count(*) FILTER (WHERE a.status <> 'resolved')::int AS active,
            (avg(EXTRACT(EPOCH FROM a.acknowledged_at - a.opened_at)) / 60)::float8 AS avg_ack_minutes,
            (avg(EXTRACT(EPOCH FROM a.resolved_at - a.opened_at)) / 60)::float8 AS avg_resolve_minutes
       ${from} WHERE ${where}`, params);
  const byDay = await q(
    `SELECT to_char(date_trunc('day', a.opened_at), 'YYYY-MM-DD') AS day,
            count(*) FILTER (WHERE a.severity = 'critical')::int AS critical, count(*) FILTER (WHERE a.severity = 'warning')::int AS warning
       ${from} WHERE ${where} GROUP BY 1 ORDER BY 1`, params);
  const byKind = await q(`SELECT a.kind, a.metric_key, count(*)::int AS count ${from} WHERE ${where} GROUP BY 1, 2 ORDER BY 3 DESC`, params);
  const byGreenhouse = await q(
    `SELECT a.greenhouse_id, g.name AS greenhouse_name, count(*)::int AS count,
            count(*) FILTER (WHERE a.severity = 'critical')::int AS critical
       ${from} WHERE ${where} GROUP BY 1, 2 ORDER BY 3 DESC`, params);
  return { totals, byDay, byKind, byGreenhouse };
}

/** Raw measurements for export, newest last. Capped to keep exports bounded. */
export async function exportRows(user: AuthUser, greenhouseIds: string[], metrics: string[], range: Range, limit = 200_000) {
  return q(
    `SELECT ms.recorded_at, f.name AS farm, g.name AS greenhouse, s.name AS sensor, s.metric_key AS metric, mt.unit,
            ms.value, ms.quality, ms.source
       FROM measurements ms
       JOIN sensors s ON s.id = ms.sensor_id
       JOIN greenhouses g ON g.id = s.greenhouse_id
       JOIN farms f ON f.id = g.farm_id
       JOIN metric_types mt ON mt.key = s.metric_key
      WHERE s.org_id = $1 AND ($2::uuid[] IS NULL OR g.farm_id = ANY($2::uuid[]))
        AND s.greenhouse_id = ANY($3::uuid[]) AND s.metric_key = ANY($4::text[])
        AND ms.recorded_at >= $5 AND ms.recorded_at < $6
      ORDER BY ms.recorded_at, g.name, s.metric_key
      LIMIT $7`, [user.orgId, user.farmIds, greenhouseIds, metrics, range.from, range.to, limit]);
}

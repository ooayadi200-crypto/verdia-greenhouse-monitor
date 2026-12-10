import { exec, onCommit, q, q1, tx, type Db } from '../db.js';
import { publish } from '../bus.js';
import { farmOfGreenhouse } from '../auth.js';
import { parseTimestamp, safeEqualHex, sha256 } from '../util.js';
import { evaluateBattery, evaluateInvalidData, evaluateThreshold, flushEffects, resolveByKeys, type Effect } from './alerts.js';

export interface DeviceRow {
  id: string; org_id: string; greenhouse_id: string | null; device_uid: string; name: string; secret_hash: string;
  status: string; report_interval_s: number; is_online: boolean; archived_at: string | null;
}
export interface IngestPayload {
  ts?: unknown;
  readings?: Array<{ metric?: unknown; value?: unknown; ts?: unknown }>;
  battery?: unknown;
  rssi?: unknown;
  firmware?: unknown;
}
export interface IngestResult {
  accepted: number;      // stored as new measurements
  duplicates: number;    // already received (same sensor + timestamp), ignored
  late: number;          // stored for history but not treated as the current condition
  rejected: Array<{ metric: string | null; reason: string }>;
}
type Transport = 'rest' | 'mqtt';

interface MetricType { key: string; name: string; unit: string; valid_min: number; valid_max: number; is_derived: boolean; decimals: number }
let metricCache: { at: number; map: Map<string, MetricType> } | null = null;
export async function metricTypes(): Promise<Map<string, MetricType>> {
  if (!metricCache || Date.now() - metricCache.at > 60_000) {
    const rows = await q<MetricType>('SELECT * FROM metric_types');
    metricCache = { at: Date.now(), map: new Map(rows.map((r) => [r.key, r])) };
  }
  return metricCache.map;
}

let settingsCache: { at: number; values: { maxFutureMs: number; maxAgeMs: number; lateAfterMs: number } } | null = null;
async function ingestSettings() {
  if (!settingsCache || Date.now() - settingsCache.at > 30_000) {
    const rows = await q<{ key: string; value: number }>(`SELECT key, value FROM system_settings WHERE org_id IS NULL AND key LIKE 'ingest.%'`);
    const get = (k: string, def: number) => Number(rows.find((r) => r.key === k)?.value ?? def);
    settingsCache = {
      at: Date.now(),
      values: {
        maxFutureMs: get('ingest.max_future_seconds', 300) * 1000,
        maxAgeMs: get('ingest.max_age_days', 30) * 86400_000,
        lateAfterMs: get('ingest.late_after_seconds', 900) * 1000,
      },
    };
  }
  return settingsCache.values;
}
export const resetIngestCaches = () => { metricCache = null; settingsCache = null; };

/** Device authentication shared by the REST endpoint and the MQTT broker. */
export async function authenticateDevice(deviceUid: string | undefined, key: string | undefined): Promise<DeviceRow | null> {
  if (!deviceUid || !key || deviceUid.length > 64 || key.length > 200) return null;
  const device = await q1<DeviceRow>('SELECT * FROM devices WHERE device_uid = $1', [deviceUid]);
  if (!device) {
    safeEqualHex(sha256(key), sha256('x')); // keep timing similar whether or not the device exists
    return null;
  }
  if (!safeEqualHex(sha256(key), device.secret_hash) || device.status !== 'active' || device.archived_at) {
    await exec(`INSERT INTO device_connection_events (org_id, device_id, event, reason) VALUES ($1,$2,'auth_failed',$3)`,
      [device.org_id, device.id, device.status !== 'active' || device.archived_at ? 'device disabled' : 'wrong key']);
    return null;
  }
  return device;
}

/** Marks the device as seen; records the offline→online transition and clears its "offline" alert. */
export async function touchDevice(db: Db, device: DeviceRow, transport: Transport, ip?: string | null, firmware?: string | null): Promise<Effect[]> {
  const prev = await q1<{ is_online: boolean }>(
    `UPDATE devices d SET last_seen_at = now(), is_online = true, last_transport = $2, last_ip = COALESCE($3, d.last_ip),
            firmware_version = COALESCE($4, d.firmware_version)
       FROM (SELECT id, is_online FROM devices WHERE id = $1 FOR UPDATE) old
      WHERE d.id = old.id RETURNING old.is_online`, [device.id, transport, ip ?? null, firmware ?? null], db);
  if (prev && !prev.is_online) {
    await exec(`INSERT INTO device_connection_events (org_id, device_id, event, transport) VALUES ($1,$2,'online',$3)`,
      [device.org_id, device.id, transport], db);
    onCommit(db, async () => publish({ type: 'device', orgId: device.org_id, farmId: await farmOfGreenhouse(device.greenhouse_id), deviceId: device.id, online: true }));
    return resolveByKeys(db, [`offline:${device.id}`]);
  }
  return [];
}

async function sensorFor(db: Db, device: DeviceRow, metric: MetricType) {
  const existing = await q1('SELECT * FROM sensors WHERE device_id = $1 AND metric_key = $2', [device.id, metric.key], db);
  if (existing) return existing;
  // First reading of a known measurement type from this device: provision the sensor automatically.
  return (await q1(
    `INSERT INTO sensors (org_id, device_id, greenhouse_id, metric_key, name) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (device_id, metric_key) WHERE device_id IS NOT NULL DO UPDATE SET name = sensors.name RETURNING *`,
    [device.org_id, device.id, device.greenhouse_id, metric.key, `${device.name} · ${metric.name}`], db))!;
}

interface StoreOutcome { stored: boolean; current: boolean }

/**
 * Stores one validated value. Guarantees:
 *  - duplicates (same sensor + timestamp) are ignored by the primary key;
 *  - the sensor's "latest value" only moves forward in time, so a delayed measurement can never
 *    overwrite a newer one;
 *  - only CURRENT data (in order and fresh) is handed to the alert engine and the live dashboard.
 */
async function storeValue(
  db: Db, sensor: any, value: number, raw: number, at: Date, source: 'rest' | 'mqtt' | 'derived', lateAfterMs: number, effects: Effect[], now: Date,
): Promise<StoreOutcome> {
  const outOfOrder = sensor.last_recorded_at != null && at.getTime() <= new Date(sensor.last_recorded_at).getTime();
  const stale = now.getTime() - at.getTime() > lateAfterMs;
  const current = !outOfOrder && !stale;
  const inserted = await exec(
    `INSERT INTO measurements (sensor_id, recorded_at, greenhouse_id, value, raw_value, quality, source)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (sensor_id, recorded_at) DO NOTHING`,
    [sensor.id, at, sensor.greenhouse_id, value, raw, current ? 'good' : 'late', source], db);
  if (inserted === 0) return { stored: false, current: false };

  await exec(
    `INSERT INTO measurement_hourly (sensor_id, bucket, greenhouse_id, n, sum_value, min_value, max_value)
     VALUES ($1, date_trunc('hour', $2::timestamptz), $3, 1, $4, $4, $4)
     ON CONFLICT (sensor_id, bucket) DO UPDATE SET n = measurement_hourly.n + 1, sum_value = measurement_hourly.sum_value + EXCLUDED.sum_value,
       min_value = LEAST(measurement_hourly.min_value, EXCLUDED.min_value), max_value = GREATEST(measurement_hourly.max_value, EXCLUDED.max_value)`,
    [sensor.id, at, sensor.greenhouse_id, value], db);

  if (!outOfOrder) {
    await exec(
      `UPDATE sensors SET last_value = $2, last_recorded_at = $3, last_received_at = now(), last_quality = $4
        WHERE id = $1 AND (last_recorded_at IS NULL OR last_recorded_at < $3)`,
      [sensor.id, value, at, current ? 'good' : 'late'], db);
    sensor.last_recorded_at = at;
    sensor.last_value = value;
  } else {
    await exec('UPDATE sensors SET last_received_at = now() WHERE id = $1', [sensor.id], db);
  }

  if (current) {
    effects.push(...(await evaluateThreshold(db, sensor, value, at)));
    const event = { orgId: sensor.org_id as string, greenhouseId: sensor.greenhouse_id as string | null, sensorId: sensor.id as string, metric: sensor.metric_key as string };
    // Browsers are told only after the measurement is committed, so a refetch always sees it.
    onCommit(db, async () => publish({ type: 'measurement', ...event, farmId: await farmOfGreenhouse(event.greenhouseId), value, recordedAt: at.toISOString() }));
  }
  return { stored: true, current };
}

/** Vapor pressure deficit (kPa) from air temperature (°C) and relative humidity (%), Tetens equation. */
export function computeVpd(tempC: number, rhPct: number): number {
  const svp = 0.6108 * Math.exp((17.27 * tempC) / (tempC + 237.3));
  return Math.max(0, svp * (1 - rhPct / 100));
}

/** Recomputes VPD for a greenhouse when fresh temperature AND humidity are both available. */
async function deriveVpd(db: Db, orgId: string, greenhouseId: string, lateAfterMs: number, effects: Effect[], now: Date) {
  const inputs = await q<{ metric_key: string; value: number; at: Date }>(
    `SELECT metric_key, avg(last_value)::float8 AS value, max(last_recorded_at) AS at
       FROM sensors
      WHERE greenhouse_id = $1 AND metric_key IN ('air_temperature','humidity') AND is_active AND NOT is_derived
        AND last_quality = 'good' AND last_recorded_at > $2::timestamptz - interval '10 minutes'
      GROUP BY metric_key`, [greenhouseId, now], db);
  const temp = inputs.find((i) => i.metric_key === 'air_temperature');
  const rh = inputs.find((i) => i.metric_key === 'humidity');
  if (!temp || !rh) return; // VPD is only calculated when both measurements exist
  const at = new Date(Math.max(new Date(temp.at).getTime(), new Date(rh.at).getTime()));
  const vpd = Math.round(computeVpd(temp.value, rh.value) * 1000) / 1000;
  const sensor =
    (await q1(`SELECT * FROM sensors WHERE greenhouse_id = $1 AND metric_key = 'vpd' AND is_derived`, [greenhouseId], db)) ??
    (await q1(
      `INSERT INTO sensors (org_id, greenhouse_id, metric_key, name, is_derived) VALUES ($1,$2,'vpd','VPD (calculated)',true)
       ON CONFLICT (greenhouse_id, metric_key) WHERE is_derived DO UPDATE SET name = sensors.name RETURNING *`, [orgId, greenhouseId], db));
  if (!sensor.is_active) return;
  await storeValue(db, sensor, vpd, vpd, at, 'derived', lateAfterMs, effects, now);
}

/** Validates and stores one telemetry message from an authenticated device. */
export async function ingest(device: DeviceRow, payload: IngestPayload, transport: Transport, ip?: string | null): Promise<IngestResult> {
  const result: IngestResult = { accepted: 0, duplicates: 0, late: 0, rejected: [] };
  const now = new Date();
  const settings = await ingestSettings();
  const metrics = await metricTypes();
  const effects: Effect[] = [];

  const readings = Array.isArray(payload.readings) ? payload.readings.slice(0, 100) : [];
  if (payload.battery !== undefined) readings.push({ metric: 'battery', value: payload.battery });
  if (payload.rssi !== undefined) readings.push({ metric: 'rssi', value: payload.rssi });
  const defaultTs = payload.ts === undefined || payload.ts === null ? now : parseTimestamp(payload.ts);

  await tx(async (db) => {
    effects.push(...(await touchDevice(db, device, transport, ip, typeof payload.firmware === 'string' ? payload.firmware.slice(0, 40) : null)));
    let touchedClimate = false;

    const reject = async (metric: string | null, raw: unknown, reason: string, at: Date | null) => {
      result.rejected.push({ metric, reason });
      await exec(
        `INSERT INTO rejected_measurements (org_id, device_id, metric_key, raw_value, reason, recorded_at) VALUES ($1,$2,$3,$4,$5,$6)`,
        [device.org_id, device.id, metric && metrics.has(metric) ? metric : null, String(raw).slice(0, 60), reason, at], db);
      effects.push(...(await evaluateInvalidData(db, device, metric && metrics.has(metric) ? metric : null)));
    };

    for (const r of readings) {
      const metricKey = typeof r?.metric === 'string' ? r.metric : null;
      const metric = metricKey ? metrics.get(metricKey) : undefined;
      if (!metric || metric.is_derived) { await reject(metricKey?.slice(0, 40) ?? null, r?.value, 'unknown_metric', null); continue; }

      const at = r.ts === undefined || r.ts === null ? defaultTs : parseTimestamp(r.ts);
      if (!at) { await reject(metric.key, r.value, 'invalid_timestamp', null); continue; }
      if (at.getTime() - now.getTime() > settings.maxFutureMs) { await reject(metric.key, r.value, 'timestamp_in_future', at); continue; }
      if (now.getTime() - at.getTime() > settings.maxAgeMs) { await reject(metric.key, r.value, 'timestamp_too_old', at); continue; }

      const raw = typeof r.value === 'number' ? r.value : typeof r.value === 'string' && r.value.trim() !== '' ? Number(r.value) : NaN;
      if (!Number.isFinite(raw)) { await reject(metric.key, r.value, 'not_a_number', at); continue; }

      const sensor = await sensorFor(db, device, metric);
      if (!sensor.is_active) { result.rejected.push({ metric: metric.key, reason: 'sensor_disabled' }); continue; }
      const value = raw * sensor.calibration_scale + sensor.calibration_offset;
      if (value < metric.valid_min || value > metric.valid_max) { await reject(metric.key, raw, 'out_of_range', at); continue; }

      const outcome = await storeValue(db, sensor, value, raw, at, transport, settings.lateAfterMs, effects, now);
      if (!outcome.stored) { result.duplicates++; continue; }
      result.accepted++;
      if (!outcome.current) { result.late++; continue; }

      // Fresh valid data clears "missing data" / "invalid data" conditions for this sensor.
      effects.push(...(await resolveByKeys(db, [`missing:${sensor.id}`, `invalid:${device.id}:${metric.key}`])));
      if (metric.key === 'battery') {
        await exec('UPDATE devices SET last_battery_pct = $2 WHERE id = $1', [device.id, value], db);
        effects.push(...(await evaluateBattery(db, device, value)));
      }
      if (metric.key === 'rssi') await exec('UPDATE devices SET last_rssi_dbm = $2 WHERE id = $1', [device.id, value], db);
      if (metric.key === 'air_temperature' || metric.key === 'humidity') touchedClimate = true;
    }

    if (touchedClimate && device.greenhouse_id) await deriveVpd(db, device.org_id, device.greenhouse_id, settings.lateAfterMs, effects, now);
  });

  await flushEffects(effects);
  return result;
}

/** Heartbeat: "I am alive" without measurements. */
export async function heartbeat(device: DeviceRow, transport: Transport, ip?: string | null) {
  const effects = await tx((db) => touchDevice(db, device, transport, ip));
  await flushEffects(effects);
}

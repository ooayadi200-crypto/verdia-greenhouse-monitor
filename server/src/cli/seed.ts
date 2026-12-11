/**
 * Demonstration dataset: two independent organisations, several farms and greenhouses, devices
 * with different sensor sets, 14 days of history, demo thresholds and a few past alerts.
 *   npm run seed            create the demo data (refuses if it already exists)
 *   npm run seed -- --reset delete the demo organisations first, then recreate them
 * Demo thresholds are illustrative only - they are NOT validated crop recommendations.
 */
import { writeFileSync } from 'node:fs';
import { randomInt } from 'node:crypto';
import path from 'node:path';
import { exec, migrate, pool, q, q1 } from '../db.js';
import { ensureOrgDefaults } from '../auth.js';
import { hashPassword, randomToken, sha256 } from '../util.js';
import { newState, sample, type Scenario, type SimDevice } from '../services/simulator.js';
import { computeVpd } from '../services/ingest.js';

const reset = process.argv.includes('--reset');
// SEED_OUT_DIR lets a hosted demo be seeded without overwriting the local demo's credential files.
const root = process.env.SEED_OUT_DIR ? path.resolve(process.env.SEED_OUT_DIR) : path.resolve(process.cwd(), '..');
const DEMO_SLUGS = ['atlas-verde-demo', 'nile-delta-demo'];
const HISTORY_DAYS = 14;
const STEP_MIN = 10;

type Limits = [number | null, number | null, number | null, number | null]; // warnMin, warnMax, critMin, critMax
interface GhDef {
  name: string; crop: string; stage: string; size: [number, number, number];
  devices: Array<{ name: string; metrics: string[]; scenario: Scenario; model: string }>;
  thresholds: Record<string, Limits>;
  episode?: 'heat';
}

const CLIMATE = ['air_temperature', 'humidity', 'battery', 'rssi'];
const farmsA: Array<{ name: string; location: string; lat: number; lng: number; greenhouses: GhDef[] }> = [
  {
    name: 'Cap Bon Farm', location: 'Nabeul', lat: 36.4513, lng: 10.7357,
    greenhouses: [
      { name: 'Tomato House A', crop: 'Tomato', stage: 'fruiting', size: [60, 9.6, 4.5],
        devices: [{ name: 'Climate node A1', metrics: [...CLIMATE, 'co2', 'light', 'pressure'], scenario: 'normal', model: 'ESP32 + SHT31 + SCD41' },
                  { name: 'Soil node A2', metrics: ['soil_temperature', 'soil_moisture', 'ec', 'battery', 'rssi'], scenario: 'normal', model: 'ESP32 + capacitive probe' }],
        thresholds: { air_temperature: [16, 28, 12, 33], humidity: [55, 85, 40, 95], co2: [350, 1200, null, 1800], soil_moisture: [40, 80, 30, null], vpd: [0.4, 1.4, null, 2.2] } },
      { name: 'Tomato House B', crop: 'Tomato', stage: 'flowering', size: [60, 9.6, 4.5], episode: 'heat',
        devices: [{ name: 'Climate node B1', metrics: [...CLIMATE, 'co2', 'par'], scenario: 'heat', model: 'ESP32 + SHT31 + SCD41' }],
        thresholds: { air_temperature: [16, 28, 12, 33], humidity: [55, 85, 40, 95], vpd: [0.4, 1.4, null, 2.2] } },
      { name: 'Pepper Tunnel', crop: 'Pepper', stage: 'vegetative', size: [40, 8, 3.5],
        devices: [{ name: 'Tunnel node P1', metrics: [...CLIMATE, 'soil_moisture'], scenario: 'low_battery', model: 'ESP32 battery node' }],
        thresholds: { air_temperature: [18, 30, 13, 35], humidity: [50, 80, 35, 95], soil_moisture: [45, 80, 30, null] } },
    ],
  },
  {
    name: 'Sahel Farm', location: 'Sousse', lat: 35.8256, lng: 10.6084,
    greenhouses: [
      { name: 'Cucumber House 1', crop: 'Cucumber', stage: 'fruiting', size: [50, 9.6, 4],
        devices: [{ name: 'Climate node C1', metrics: [...CLIMATE, 'light'], scenario: 'normal', model: 'ESP32 + BME280' },
                  { name: 'Soil node C2', metrics: ['soil_temperature', 'soil_moisture', 'battery', 'rssi'], scenario: 'dry', model: 'ESP32 + capacitive probe' }],
        thresholds: { air_temperature: [18, 30, 14, 35], humidity: [60, 90, 45, 98], soil_moisture: [45, 85, 30, null] } },
      { name: 'Lettuce Nursery', crop: 'Lettuce', stage: 'seedling', size: [24, 8, 3],
        devices: [{ name: 'Nursery node L1', metrics: [...CLIMATE, 'light'], scenario: 'normal', model: 'ESP32 + SHT31' }],
        thresholds: { air_temperature: [12, 24, 7, 29], humidity: [50, 80, 35, 92] } },
    ],
  },
  {
    name: 'Oasis Research Plot', location: 'Tozeur', lat: 33.9197, lng: 8.1335,
    greenhouses: [
      { name: 'Strawberry Tunnel', crop: 'Strawberry', stage: 'flowering', size: [30, 7, 3],
        devices: [{ name: 'Tunnel node S1', metrics: [...CLIMATE, 'soil_moisture'], scenario: 'offline', model: 'ESP32 LTE node' }],
        thresholds: { air_temperature: [10, 26, 4, 32], humidity: [55, 85, 40, 95] } },
      { name: 'Basil Hydroponics', crop: 'Basil', stage: 'vegetative', size: [18, 6, 3],
        devices: [{ name: 'Climate node H1', metrics: [...CLIMATE], scenario: 'normal', model: 'ESP32 + SHT31' },
                  { name: 'Nutrient node H2', metrics: ['ec', 'ph', 'water_level', 'battery', 'rssi'], scenario: 'faulty', model: 'ESP32 + EC/pH interface' }],
        thresholds: { air_temperature: [18, 28, 14, 33], ec: [1.2, 2.8, 0.8, 3.5], ph: [5.5, 6.5, 5.0, 7.2], water_level: [30, null, 15, null] } },
    ],
  },
];

async function createOrg(name: string, slug: string, users: Array<[string, string, string]>, password: string) {
  const org = (await q1<{ id: string }>(`INSERT INTO organizations (name, slug, timezone) VALUES ($1,$2,'Africa/Tunis') RETURNING id`, [name, slug]))!;
  await ensureOrgDefaults(org.id);
  const hash = await hashPassword(password);
  const ids: Record<string, string> = {};
  for (const [email, fullName, role] of users) {
    const u = await q1<{ id: string }>(
      `INSERT INTO users (org_id, email, full_name, password_hash, role_key) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [org.id, email, fullName, hash, role]);
    ids[role] = u!.id;
  }
  return { orgId: org.id, users: ids };
}

async function createGreenhouse(orgId: string, farmId: string, g: GhDef, sim: SimDevice[], seedBase: number) {
  const crop = await q1<{ id: string }>('SELECT id FROM crops WHERE org_id IS NULL AND name = $1', [g.crop]);
  const gh = (await q1<{ id: string }>(
    `INSERT INTO greenhouses (org_id, farm_id, name, length_m, width_m, height_m, crop_id, growth_stage) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [orgId, farmId, g.name, g.size[0], g.size[1], g.size[2], crop?.id ?? null, g.stage]))!;

  for (const [metric, [warnMin, warnMax, critMin, critMax]] of Object.entries(g.thresholds)) {
    await exec(
      `INSERT INTO thresholds (org_id, greenhouse_id, metric_key, warn_min, warn_max, crit_min, crit_max, delay_seconds, hysteresis, reminder_minutes, escalate_after_minutes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,30,60)`,
      [orgId, gh.id, metric, warnMin, warnMax, critMin, critMax, metric === 'air_temperature' ? 60 : 0, metric === 'ph' || metric === 'ec' || metric === 'vpd' ? 0.05 : 0.5]);
  }
  // A night profile for air temperature shows the day/night feature.
  const t = g.thresholds.air_temperature;
  if (t) {
    await exec(
      `INSERT INTO thresholds (org_id, greenhouse_id, metric_key, profile, warn_min, warn_max, crit_min, crit_max, delay_seconds, hysteresis, reminder_minutes, escalate_after_minutes)
       VALUES ($1,$2,'air_temperature','night',$3,$4,$5,$6,60,0.5,30,60)`, [orgId, gh.id, t[0]! - 2, t[1]! - 4, t[2]! - 2, t[3]! - 3]);
  }

  const now = Date.now();
  const start = now - HISTORY_DAYS * 86400_000;
  const times: Date[] = [];
  for (let ts = start; ts <= now - STEP_MIN * 60_000; ts += STEP_MIN * 60_000) times.push(new Date(ts));
  const climate: Record<string, number[]> = {};

  for (const [di, d] of g.devices.entries()) {
    const key = `vd_${randomToken(27)}`;
    const uid = `gh-${g.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 20)}-${di + 1}`;
    const device = (await q1<{ id: string }>(
      `INSERT INTO devices (org_id, greenhouse_id, device_uid, name, model, firmware_version, secret_hash, secret_hint, report_interval_s, is_online, last_seen_at, last_transport)
       VALUES ($1,$2,$3,$4,$5,'1.2.0',$6,$7,30,true,now(),'mqtt') RETURNING id`,
      [orgId, gh.id, uid, d.name, d.model, sha256(key), key.slice(-4)]))!;
    await exec(`INSERT INTO device_connection_events (org_id, device_id, event, transport, occurred_at) VALUES ($1,$2,'online','mqtt', now() - interval '14 days')`, [orgId, device.id]);
    sim.push({ uid, key, name: d.name, greenhouse: g.name, metrics: d.metrics, intervalS: 30, scenario: d.scenario });

    const state = newState(seedBase + di * 7 + 3, 'normal');
    for (const metric of d.metrics) {
      const mt = (await q1<{ name: string }>('SELECT name FROM metric_types WHERE key = $1', [metric]))!;
      const sensor = (await q1<{ id: string }>(
        `INSERT INTO sensors (org_id, device_id, greenhouse_id, metric_key, name, calibrated_at, calibration_notes)
         VALUES ($1,$2,$3,$4,$5, now() - interval '30 days', 'Factory calibration') RETURNING id`,
        [orgId, device.id, gh.id, metric, `${d.name} · ${mt.name}`]))!;
      const values = times.map((at, i) => {
        // One historical heat episode (about 3 days ago) makes the reports worth reading.
        const ageH = (now - at.getTime()) / 3600_000;
        const inEpisode = g.episode === 'heat' && ageH > 68 && ageH < 74;
        state.battery = 96 - (i / times.length) * 12;
        return sample(metric, at, inEpisode ? 'heat' : 'normal', state);
      });
      if (metric === 'air_temperature' || metric === 'humidity') climate[metric] = values;
      await insertHistory(sensor.id, gh.id, times, values);
    }
  }
  if (climate.air_temperature && climate.humidity) {
    const sensor = (await q1<{ id: string }>(
      `INSERT INTO sensors (org_id, greenhouse_id, metric_key, name, is_derived) VALUES ($1,$2,'vpd','VPD (calculated)',true) RETURNING id`, [orgId, gh.id]))!;
    await insertHistory(sensor.id, gh.id, times, climate.air_temperature.map((tc, i) => Math.round(computeVpd(tc, climate.humidity[i]) * 1000) / 1000), 'derived');
  }
  return gh.id;
}

async function insertHistory(sensorId: string, greenhouseId: string, times: Date[], values: number[], source = 'import') {
  await exec(
    `INSERT INTO measurements (sensor_id, recorded_at, greenhouse_id, value, raw_value, quality, source)
     SELECT $1, u.t, $2, u.v, u.v, 'good', $5 FROM unnest($3::timestamptz[], $4::float8[]) AS u(t, v)`,
    [sensorId, greenhouseId, times, values, source]);
  await exec(
    `INSERT INTO measurement_hourly (sensor_id, bucket, greenhouse_id, n, sum_value, min_value, max_value)
     SELECT sensor_id, date_trunc('hour', recorded_at), $2, count(*), sum(value), min(value), max(value)
       FROM measurements WHERE sensor_id = $1 GROUP BY 1, 2`, [sensorId, greenhouseId]);
  await exec(
    `UPDATE sensors SET last_value = $2, last_recorded_at = $3, last_received_at = now(), last_quality = 'good' WHERE id = $1`,
    [sensorId, values[values.length - 1], times[times.length - 1]]);
}

/** A few resolved alerts from the past, so the history and frequency reports are not empty. */
async function pastAlert(orgId: string, greenhouseId: string, metric: string, hoursAgo: number, durationMin: number, severity: string,
                         kind: string, value: number, limitValue: number, ackBy: string | null) {
  const sensor = await q1<{ id: string; device_id: string }>('SELECT id, device_id FROM sensors WHERE greenhouse_id = $1 AND metric_key = $2 LIMIT 1', [greenhouseId, metric]);
  if (!sensor) return;
  const a = (await q1<{ id: string }>(
    `INSERT INTO alerts (org_id, greenhouse_id, device_id, sensor_id, kind, metric_key, severity, status, dedupe_key, trigger_value, peak_value, last_value,
                         limit_value, opened_at, acknowledged_at, acknowledged_by, resolved_at, resolution, notify_channels)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'resolved',$8,$9,$9,$10,$10, now() - make_interval(hours => $11),
             CASE WHEN $12::uuid IS NULL THEN NULL ELSE now() - make_interval(hours => $11) + interval '9 minutes' END, $12,
             now() - make_interval(hours => $11) + make_interval(mins => $13), 'auto', ARRAY['in_app'])
     RETURNING id`,
    [orgId, greenhouseId, sensor.device_id, sensor.id, kind, metric, severity, `seed:${randomToken(6)}`, value, limitValue, hoursAgo, ackBy, durationMin]))!;
  await exec(
    `INSERT INTO alert_events (alert_id, org_id, type, user_id, data, occurred_at)
     SELECT $1, $2, x.type, x.uid, '{}'::jsonb, x.at FROM (VALUES
       ('opened', NULL::uuid, now() - make_interval(hours => $3)),
       ('acknowledged', $4::uuid, now() - make_interval(hours => $3) + interval '9 minutes'),
       ('recovered', NULL::uuid, now() - make_interval(hours => $3) + make_interval(mins => $5))) AS x(type, uid, at)
      WHERE x.type <> 'acknowledged' OR $4::uuid IS NOT NULL`, [a.id, orgId, hoursAgo, ackBy, durationMin]);
}

async function main() {
  await migrate();
  const existing = await q('SELECT id, slug FROM organizations WHERE slug = ANY($1::text[])', [DEMO_SLUGS]);
  if (existing.length && !reset) {
    console.log('Demo data already exists. Use "npm run seed -- --reset" to recreate it.');
    return;
  }
  if (existing.length) {
    await exec('DELETE FROM organizations WHERE slug = ANY($1::text[])', [DEMO_SLUGS]);
    console.log('Removed previous demo organisations.');
  }
  await q('SELECT ensure_measurement_partitions(1, 3)');

  const password = process.env.DEMO_PASSWORD || `Verdia-${randomToken(9)}-${randomInt(10, 100)}`;
  const sim: SimDevice[] = [];

  const a = await createOrg('Atlas Verde Farms (demo)', DEMO_SLUGS[0], [
    ['admin@atlasverde.example', 'Amira Ben Salah', 'admin'], ['manager@atlasverde.example', 'Karim Trabelsi', 'manager'],
    ['operator@atlasverde.example', 'Sami Gharbi', 'operator'], ['viewer@atlasverde.example', 'Leila Mansour', 'viewer'],
  ], password);
  const farmIds: string[] = [];
  const ghIds: Record<string, string> = {};
  let seedBase = 11;
  for (const f of farmsA) {
    const farm = (await q1<{ id: string }>(
      `INSERT INTO farms (org_id, name, location, latitude, longitude, timezone) VALUES ($1,$2,$3,$4,$5,'Africa/Tunis') RETURNING id`,
      [a.orgId, f.name, f.location, f.lat, f.lng]))!;
    farmIds.push(farm.id);
    for (const g of f.greenhouses) {
      ghIds[g.name] = await createGreenhouse(a.orgId, farm.id, g, sim, (seedBase += 13));
      console.log(`  + ${f.name} / ${g.name}`);
    }
  }
  // Farm assignments: the manager runs two farms, the operator one, the viewer another.
  for (const [role, idx] of [['manager', 0], ['manager', 1], ['operator', 0], ['viewer', 1]] as const) {
    await exec('INSERT INTO user_farm_access (user_id, farm_id) VALUES ($1,$2)', [a.users[role], farmIds[idx]]);
  }
  // A spare device not yet installed anywhere.
  const spareKey = `vd_${randomToken(27)}`;
  await exec(`INSERT INTO devices (org_id, device_uid, name, model, secret_hash, secret_hint) VALUES ($1,'gh-spare-node-1','Spare node (not installed)','ESP32 + SHT31',$2,$3)`,
    [a.orgId, sha256(spareKey), spareKey.slice(-4)]);

  await pastAlert(a.orgId, ghIds['Tomato House B'], 'air_temperature', 72, 310, 'critical', 'threshold_high', 35.8, 33, a.users.manager);
  await pastAlert(a.orgId, ghIds['Tomato House A'], 'humidity', 150, 95, 'warning', 'threshold_high', 88.4, 85, a.users.operator);
  await pastAlert(a.orgId, ghIds['Cucumber House 1'], 'soil_moisture', 200, 180, 'warning', 'threshold_low', 41.2, 45, null);
  await pastAlert(a.orgId, ghIds['Lettuce Nursery'], 'air_temperature', 250, 60, 'warning', 'threshold_high', 25.1, 24, a.users.manager);
  await pastAlert(a.orgId, ghIds['Basil Hydroponics'], 'ph', 30, 140, 'warning', 'threshold_high', 6.72, 6.5, null);

  // Second, completely separate organisation (demonstrates tenant isolation).
  const b = await createOrg('Nile Delta Growers (demo)', DEMO_SLUGS[1], [['admin@niledelta.example', 'Youssef Adel', 'admin']], password);
  const farmB = (await q1<{ id: string }>(`INSERT INTO farms (org_id, name, location, timezone) VALUES ($1,'Delta Farm','Mansoura','Africa/Cairo') RETURNING id`, [b.orgId]))!;
  await createGreenhouse(b.orgId, farmB.id, {
    name: 'Delta Cucumber House', crop: 'Cucumber', stage: 'vegetative', size: [45, 9, 4],
    devices: [{ name: 'Delta node 1', metrics: [...CLIMATE, 'soil_moisture'], scenario: 'normal', model: 'ESP32 + SHT31' }],
    thresholds: { air_temperature: [18, 30, 14, 35], humidity: [55, 90, 40, 98] },
  }, sim, 97);

  writeFileSync(path.join(root, '.simulator.json'), JSON.stringify({ generatedAt: new Date().toISOString(), devices: sim }, null, 2));
  writeFileSync(path.join(root, '.demo-credentials.json'), JSON.stringify({
    note: 'Local demonstration accounts. This file is git-ignored. All accounts share the same generated password.',
    password,
    accounts: [
      { organisation: 'Atlas Verde Farms (demo)', email: 'admin@atlasverde.example', role: 'admin' },
      { organisation: 'Atlas Verde Farms (demo)', email: 'manager@atlasverde.example', role: 'manager', farms: 'Cap Bon Farm, Sahel Farm' },
      { organisation: 'Atlas Verde Farms (demo)', email: 'operator@atlasverde.example', role: 'operator', farms: 'Cap Bon Farm' },
      { organisation: 'Atlas Verde Farms (demo)', email: 'viewer@atlasverde.example', role: 'viewer', farms: 'Sahel Farm' },
      { organisation: 'Nile Delta Growers (demo)', email: 'admin@niledelta.example', role: 'admin' },
    ],
  }, null, 2));
  const counts = await q1(`SELECT (SELECT count(*) FROM measurements)::int AS measurements, (SELECT count(*) FROM sensors)::int AS sensors, (SELECT count(*) FROM devices)::int AS devices`);
  console.log(`Seeded: ${counts.devices} devices, ${counts.sensors} sensors, ${counts.measurements} measurements.`);
  console.log(`Demo sign-in details written to ${path.join(root, '.demo-credentials.json')}`);
  console.log(`Simulator profile written to ${path.join(root, '.simulator.json')}`);
}

main().catch((err) => { console.error(err); process.exitCode = 1; }).finally(() => pool.end());

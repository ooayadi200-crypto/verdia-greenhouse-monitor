import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { activeAlerts, addDevice, addGreenhouse, getApp, newOrg, q1, reading, send, sensorOf, setThreshold } from './helpers';
import { q } from '../src/db';
import { computeVpd } from '../src/services/ingest';

let app: FastifyInstance;
beforeAll(async () => { app = await getApp(); });
afterAll(async () => { await app.close(); });

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

describe('farm and greenhouse management', () => {
  it('creates, edits, archives and restores farms and greenhouses', async () => {
    const { client } = await newOrg(app);
    const farm = await client.post('/farms', { name: 'North Farm', location: 'Valley', latitude: 36.8, longitude: 10.2, timezone: 'Africa/Tunis' });
    expect(farm.status).toBe(201);
    const crops = (await client.get('/crops')).body.crops;
    const tomato = crops.find((c: any) => c.name === 'Tomato');
    const gh = await client.post('/greenhouses', { farmId: farm.body.id, name: 'House 1', lengthM: 40, widthM: 8, heightM: 3.5, cropId: tomato.id, growthStage: 'flowering' });
    expect(gh.status).toBe(201);

    expect((await client.patch(`/greenhouses/${gh.body.id}`, { name: 'House One', growthStage: 'fruiting', lengthM: null })).status).toBe(200);
    const detail = (await client.get(`/greenhouses/${gh.body.id}`)).body.greenhouse;
    expect(detail).toMatchObject({ name: 'House One', growth_stage: 'fruiting', crop_name: 'Tomato', length_m: null, width_m: 8, status: 'no_data' });

    expect((await client.post(`/greenhouses/${gh.body.id}/archive`)).status).toBe(200);
    expect((await client.get('/greenhouses')).body.greenhouses).toEqual([]);
    expect((await client.get('/greenhouses?includeArchived=true')).body.greenhouses.length).toBe(1);
    expect((await client.post(`/greenhouses/${gh.body.id}/restore`)).status).toBe(200);
    expect((await client.get('/greenhouses')).body.greenhouses.length).toBe(1);

    expect((await client.post(`/farms/${farm.body.id}/archive`)).status).toBe(200);
    expect((await client.get('/farms')).body.farms).toEqual([]);
    expect((await client.post('/greenhouses', { farmId: farm.body.id, name: 'Late' })).status).toBe(400);
  });

  it('manages thresholds with validation and uniqueness', async () => {
    const { client } = await newOrg(app);
    const { greenhouseId } = await addGreenhouse(client);
    const id = await setThreshold(client, greenhouseId, { metricKey: 'air_temperature', warnMin: 16, warnMax: 28, critMin: 10, critMax: 34, delaySeconds: 120, hysteresis: 0.5 });
    expect((await client.post(`/greenhouses/${greenhouseId}/thresholds`, { metricKey: 'air_temperature', warnMax: 30 })).status).toBe(409);
    expect((await client.post(`/greenhouses/${greenhouseId}/thresholds`, { metricKey: 'air_temperature', profile: 'night', warnMax: 24 })).status).toBe(201);
    expect((await client.post(`/greenhouses/${greenhouseId}/thresholds`, { metricKey: 'unknown_thing', warnMax: 1 })).status).toBe(400);
    expect((await client.patch(`/thresholds/${id}`, { critMax: 20 })).status).toBe(400); // critical max below warning max
    expect((await client.patch(`/thresholds/${id}`, { warnMax: 29, enabled: false })).status).toBe(200);
    const list = (await client.get(`/greenhouses/${greenhouseId}/thresholds`)).body.thresholds;
    expect(list.length).toBe(2);
    expect(list.find((t: any) => t.id === id)).toMatchObject({ warn_max: 29, enabled: false, delay_seconds: 120 });
    expect((await client.del(`/thresholds/${id}`)).status).toBe(200);
  });
});

describe('sensor registration', () => {
  it('registers a device with unique credentials shown once, and rotates them', async () => {
    const { client } = await newOrg(app);
    const { greenhouseId } = await addGreenhouse(client);
    const res = await client.post('/devices', { name: 'Climate node', greenhouseId, deviceUid: `node-${Date.now()}`, metrics: ['air_temperature', 'humidity', 'vpd', 'bogus'] });
    expect(res.status).toBe(201);
    expect(res.body.deviceKey).toMatch(/^vd_.{30,}$/);
    const dev = { id: res.body.id, uid: res.body.deviceUid, key: res.body.deviceKey };
    const detail = (await client.get(`/devices/${dev.id}`)).body;
    // Derived (vpd) and unknown metrics are not provisioned as physical sensors.
    expect(detail.sensors.map((s: any) => s.metric_key).sort()).toEqual(['air_temperature', 'humidity']);

    expect((await send(app, dev, reading('humidity', 60))).status).toBe(202);
    const rotated = (await client.post(`/devices/${dev.id}/rotate-key`)).body;
    expect((await send(app, dev, reading('humidity', 61))).status).toBe(401);       // old key is dead
    expect((await send(app, dev, reading('humidity', 61), rotated.deviceKey)).status).toBe(202);

    await client.patch(`/devices/${dev.id}`, { status: 'disabled' });
    expect((await send(app, dev, reading('humidity', 62), rotated.deviceKey)).status).toBe(401);
    const events = (await client.get(`/devices/${dev.id}`)).body.connections.map((c: any) => c.event);
    expect(events).toEqual(expect.arrayContaining(['online', 'key_rotated', 'auth_failed']));
  });

  it('rejects unknown devices and wrong keys', async () => {
    const { client } = await newOrg(app);
    const dev = await addDevice(client, null);
    expect((await send(app, { ...dev, uid: 'does-not-exist' }, reading('humidity', 50))).status).toBe(401);
    expect((await send(app, dev, reading('humidity', 50), 'vd_wrong')).status).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/v1/ingest', payload: reading('humidity', 50) })).statusCode).toBe(401);
  });
});

describe('measurement ingestion', () => {
  it('stores valid measurements durably with units, timestamps and quality', async () => {
    const { client } = await newOrg(app);
    const { greenhouseId } = await addGreenhouse(client);
    const dev = await addDevice(client, greenhouseId);
    const ts = iso(5_000);
    const res = await send(app, dev, { ts, readings: [{ metric: 'air_temperature', value: 23.4 }, { metric: 'soil_moisture', value: '57.5' }], battery: 88, rssi: -61 });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ accepted: 4, duplicates: 0, late: 0, rejected: [] });

    const stored = await q(
      `SELECT s.metric_key, m.value, m.quality, m.source, m.recorded_at, m.greenhouse_id FROM measurements m JOIN sensors s ON s.id = m.sensor_id
        WHERE s.device_id = $1 ORDER BY s.metric_key`, [dev.id]);
    expect(stored.map((r) => [r.metric_key, r.value])).toEqual([['air_temperature', 23.4], ['battery', 88], ['rssi', -61], ['soil_moisture', 57.5]]);
    expect(stored.every((r) => r.quality === 'good' && r.source === 'rest' && r.greenhouse_id === greenhouseId)).toBe(true);
    expect(new Date(stored[0].recorded_at).toISOString()).toBe(ts);

    const gh = (await client.get(`/greenhouses/${greenhouseId}`)).body;
    const temp = gh.greenhouse.readings.find((r: any) => r.metric === 'air_temperature');
    expect(temp).toMatchObject({ value: 23.4, quality: 'good', level: 'normal' });
    expect(gh.devices[0]).toMatchObject({ is_online: true, last_battery_pct: 88, last_rssi_dbm: -61 });
    const hourly = await q1(`SELECT n, min_value, max_value FROM measurement_hourly WHERE sensor_id = $1`, [(await sensorOf(dev.id, 'air_temperature')).id]);
    expect(hourly).toEqual({ n: 1, min_value: 23.4, max_value: 23.4 });
  });

  it('ignores duplicate measurements', async () => {
    const { client } = await newOrg(app);
    const dev = await addDevice(client, (await addGreenhouse(client)).greenhouseId);
    const payload = reading('humidity', 64, iso(2_000));
    expect((await send(app, dev, payload)).body.accepted).toBe(1);
    const again = await send(app, dev, payload);
    expect(again.status).toBe(202);
    expect(again.body).toMatchObject({ accepted: 0, duplicates: 1 });
    const s = await sensorOf(dev.id, 'humidity');
    expect((await q1('SELECT count(*)::int AS c FROM measurements WHERE sensor_id = $1', [s.id])).c).toBe(1);
    expect((await q1('SELECT n FROM measurement_hourly WHERE sensor_id = $1', [s.id])).n).toBe(1);
  });

  it('rejects invalid measurements and keeps a record of why', async () => {
    const { client } = await newOrg(app);
    const dev = await addDevice(client, (await addGreenhouse(client)).greenhouseId);
    const res = await send(app, dev, { readings: [
      { metric: 'air_temperature', value: -127 },          // disconnected probe signature
      { metric: 'humidity', value: 'ERR' },
      { metric: 'humidity', value: null },
      { metric: 'ph', value: 19 },
      { metric: 'flux_capacitor', value: 1 },
      { metric: 'vpd', value: 1 },                         // derived metrics cannot be pushed by devices
      { metric: 'co2', value: 640 },
    ] });
    expect(res.status).toBe(202);
    expect(res.body.accepted).toBe(1);
    expect(res.body.rejected.map((r: any) => r.reason)).toEqual(['out_of_range', 'not_a_number', 'not_a_number', 'out_of_range', 'unknown_metric', 'unknown_metric']);
    expect((await q1('SELECT count(*)::int AS c FROM rejected_measurements WHERE device_id = $1', [dev.id])).c).toBe(6);
    expect((await q1(`SELECT count(*)::int AS c FROM measurements m JOIN sensors s ON s.id = m.sensor_id WHERE s.device_id = $1`, [dev.id])).c).toBe(1);
    // A message made only of invalid readings is answered with 422.
    expect((await send(app, dev, reading('humidity', 400))).status).toBe(422);
    expect((await send(app, dev, 'not json at all')).status).toBeGreaterThanOrEqual(400);
  });

  it('validates timestamps', async () => {
    const { client } = await newOrg(app);
    const dev = await addDevice(client, (await addGreenhouse(client)).greenhouseId);
    const future = await send(app, dev, reading('humidity', 50, new Date(Date.now() + 3600_000).toISOString()));
    expect(future.body.rejected[0].reason).toBe('timestamp_in_future');
    const ancient = await send(app, dev, reading('humidity', 50, '2001-01-01T00:00:00Z'));
    expect(ancient.body.rejected[0].reason).toBe('timestamp_too_old');
    const garbage = await send(app, dev, reading('humidity', 50, 'yesterday-ish'));
    expect(garbage.body.rejected[0].reason).toBe('invalid_timestamp');
    // Epoch seconds and milliseconds are both accepted.
    expect((await send(app, dev, reading('humidity', 50, Math.floor(Date.now() / 1000) - 20))).body.accepted).toBe(1);
    expect((await send(app, dev, reading('humidity', 51, Date.now() - 5_000))).body.accepted).toBe(1);
  });

  it('keeps delayed measurements for history without replacing newer readings or raising alerts', async () => {
    const { client } = await newOrg(app);
    const { greenhouseId } = await addGreenhouse(client);
    const dev = await addDevice(client, greenhouseId);
    await setThreshold(client, greenhouseId, { metricKey: 'air_temperature', warnMax: 30, critMax: 35 });

    expect((await send(app, dev, reading('air_temperature', 24, iso(1_000)))).body).toMatchObject({ accepted: 1, late: 0 });
    // Out of order: older than the reading we already have, and well above the critical limit.
    const outOfOrder = await send(app, dev, reading('air_temperature', 41, iso(120_000)));
    expect(outOfOrder.body).toMatchObject({ accepted: 1, late: 1 });
    // Stale: in order for a second sensor, but 2 hours old (buffered while the uplink was down).
    const stale = await send(app, dev, reading('humidity', 99, iso(2 * 3600_000)));
    expect(stale.body).toMatchObject({ accepted: 1, late: 1 });

    const temp = await sensorOf(dev.id, 'air_temperature');
    expect(temp.last_value).toBe(24);                                           // newer reading was not replaced
    expect(await activeAlerts(client, greenhouseId)).toEqual([]);               // no misleading "current" alert
    const rows = await q('SELECT value, quality FROM measurements WHERE sensor_id = $1 ORDER BY recorded_at', [temp.id]);
    expect(rows).toEqual([{ value: 41, quality: 'late' }, { value: 24, quality: 'good' }]);
    expect((await sensorOf(dev.id, 'humidity')).last_quality).toBe('late');     // shown as old data, not as current
  });

  it('applies sensor calibration', async () => {
    const { client } = await newOrg(app);
    const dev = await addDevice(client, (await addGreenhouse(client)).greenhouseId, { metrics: ['air_temperature'] });
    const s = await sensorOf(dev.id, 'air_temperature');
    expect((await client.patch(`/sensors/${s.id}`, { calibrationOffset: -1.5, calibrationScale: 1.02, calibrationNotes: 'Compared with reference probe' })).status).toBe(200);
    await send(app, dev, reading('air_temperature', 25));
    const m = await q1('SELECT value, raw_value FROM measurements WHERE sensor_id = $1', [s.id]);
    expect(m.raw_value).toBe(25);
    expect(m.value).toBeCloseTo(25 * 1.02 - 1.5, 6);
    expect((await sensorOf(dev.id, 'air_temperature')).calibrated_at).not.toBeNull();
  });

  it('calculates VPD only when temperature and humidity are both available', async () => {
    const { client } = await newOrg(app);
    const { greenhouseId } = await addGreenhouse(client);
    const dev = await addDevice(client, greenhouseId);
    await send(app, dev, reading('air_temperature', 25));
    const before = (await client.get(`/greenhouses/${greenhouseId}`)).body.greenhouse.readings;
    expect(before.find((r: any) => r.metric === 'vpd')).toBeUndefined();
    await send(app, dev, reading('humidity', 60));
    const vpd = (await client.get(`/greenhouses/${greenhouseId}`)).body.greenhouse.readings.find((r: any) => r.metric === 'vpd');
    expect(vpd.derived).toBe(true);
    expect(vpd.value).toBeCloseTo(1.267, 2);      // 3.168 kPa × (1 − 0.60)
    expect(computeVpd(25, 100)).toBe(0);
  });

  it('accepts measurements from devices that are not assigned to a greenhouse yet', async () => {
    const { client } = await newOrg(app);
    const dev = await addDevice(client, null);
    expect((await send(app, dev, reading('air_temperature', 22))).body.accepted).toBe(1);
    const { greenhouseId } = await addGreenhouse(client);
    expect((await client.patch(`/devices/${dev.id}`, { greenhouseId })).status).toBe(200);
    expect((await sensorOf(dev.id, 'air_temperature')).greenhouse_id).toBe(greenhouseId);
  });

  it('handles many devices reporting at the same instant without exhausting the connection pool', async () => {
    // Regression test: 30 simultaneous first-time reports (more than the pool size of 10), each
    // crossing a threshold so the alert path runs too. Previously this deadlocked the pool.
    const { client } = await newOrg(app);
    const devices = [];
    for (let i = 0; i < 30; i++) {
      const { greenhouseId } = await addGreenhouse(client);
      await setThreshold(client, greenhouseId, { metricKey: 'air_temperature', warnMax: 28 });
      devices.push({ greenhouseId, dev: await addDevice(client, greenhouseId) });
    }
    const results = await Promise.all(devices.map(({ dev }) =>
      send(app, dev, { readings: [{ metric: 'air_temperature', value: 31 }, { metric: 'humidity', value: 60 }], battery: 80 })));
    expect(results.map((r) => r.status)).toEqual(Array(30).fill(202));
    expect(results.every((r) => r.body.accepted === 3)).toBe(true);
    expect((await client.get('/alerts?limit=100')).body.total).toBe(30);
    expect((await client.get('/dashboard')).status).toBe(200);     // the pool is still usable afterwards
  }, 60_000);

  it('records heartbeats', async () => {
    const { client } = await newOrg(app);
    const dev = await addDevice(client, null);
    const res = await app.inject({ method: 'POST', url: '/api/v1/ingest/heartbeat', headers: { 'x-device-id': dev.uid, 'x-device-key': dev.key } });
    expect(res.statusCode).toBe(202);
    expect(res.json().reportIntervalS).toBe(30);
    expect((await q1('SELECT is_online, last_seen_at FROM devices WHERE id = $1', [dev.id])).is_online).toBe(true);
  });
});

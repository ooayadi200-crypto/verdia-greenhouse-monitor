import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import mqtt from 'mqtt';
import type { AddressInfo } from 'node:net';
import { activeAlerts, addDevice, addGreenhouse, Client, getApp, newOrg, PASSWORD, q1, reading, send, sensorOf, setThreshold } from './helpers';
import { q } from '../src/db';
import { startMqtt, mqttState } from '../src/services/mqtt';
import { dispatchPending } from '../src/services/notify';
import { runMaintenance } from '../src/services/worker';

let app: FastifyInstance;
beforeAll(async () => { app = await getApp(); });
afterAll(async () => { await app.close(); });

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T | undefined | null | false>, timeoutMs = 8000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('condition not met in time');
    await wait(100);
  }
}

describe('end-to-end pipeline', () => {
  it('sensor measurement → ingestion → database → threshold → alert → notification → live dashboard update', async () => {
    const org = await newOrg(app);
    const gh = await addGreenhouse(org.client);
    const dev = await addDevice(org.client, gh.greenhouseId);
    await setThreshold(org.client, gh.greenhouseId, { metricKey: 'air_temperature', warnMax: 28, critMax: 34 });

    // Open the real Server-Sent-Events stream a browser would use.
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as AddressInfo).port;
    const ctrl = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/stream`, { headers: { cookie: org.client.cookie }, signal: ctrl.signal });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    let streamed = '';
    const reader = res.body!.getReader();
    (async () => { try { for (;;) { const { done, value } = await reader.read(); if (done) break; streamed += Buffer.from(value).toString('utf8'); } } catch { /* aborted */ } })();
    await until(async () => streamed.includes('event: hello'));

    // 1. The sensor node sends a reading over HTTP, exactly like real hardware.
    const post = await fetch(`http://127.0.0.1:${port}/api/v1/ingest`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-device-id': dev.uid, 'x-device-key': dev.key },
      body: JSON.stringify(reading('air_temperature', 36.2)),
    });
    expect(post.status).toBe(202);

    // 2. Persisted.
    const sensor = await sensorOf(dev.id, 'air_temperature');
    expect((await q1('SELECT value FROM measurements WHERE sensor_id = $1', [sensor.id])).value).toBe(36.2);
    // 3. Threshold evaluated → 4. alert created with the right severity.
    const [alert] = await activeAlerts(org.client, gh.greenhouseId);
    expect(alert).toMatchObject({ kind: 'threshold_high', severity: 'critical', trigger_value: 36.2, limit_value: 34 });
    // 5. Notifications created and dispatched, with delivery tracking.
    await dispatchPending(100);
    const deliveries = (await org.client.get(`/alerts/${alert.id}`)).body.deliveries;
    expect(deliveries.map((d: any) => [d.channel, d.status]).sort()).toEqual([['email', 'simulated'], ['in_app', 'sent']]);
    // 6. The dashboard reflects it, and the browser was told live.
    const dash = (await org.client.get('/dashboard')).body;
    expect(dash.totals).toMatchObject({ greenhousesAbnormal: 1, criticalAlerts: 1 });
    expect(dash.greenhouses[0].readings.find((r: any) => r.metric === 'air_temperature')).toMatchObject({ value: 36.2, level: 'crit_high' });
    expect(dash.activity[0]).toMatchObject({ type: 'opened', alert_id: alert.id });
    await until(async () => streamed.includes('event: measurement') && streamed.includes('event: alert') && streamed.includes('event: notification'));
    expect(streamed).toContain(`"alertId":"${alert.id}"`);
    expect(streamed).not.toContain(org.orgId);          // internal identifiers are not broadcast

    // Another organisation listening at the same time receives nothing.
    const other = await newOrg(app);
    const otherRes = await fetch(`http://127.0.0.1:${port}/api/v1/stream`, { headers: { cookie: other.client.cookie }, signal: ctrl.signal });
    let otherStream = '';
    const otherReader = otherRes.body!.getReader();
    (async () => { try { for (;;) { const { done, value } = await otherReader.read(); if (done) break; otherStream += Buffer.from(value).toString('utf8'); } } catch { /* aborted */ } })();
    await until(async () => otherStream.includes('event: hello'));
    await send(app, dev, reading('air_temperature', 37, new Date(Date.now() + 1000).toISOString()));
    await wait(300);
    expect(otherStream).not.toContain('event: measurement');
    ctrl.abort();
  });
});

describe('MQTT ingestion', () => {
  it('authenticates devices, restricts topics and ingests telemetry', async () => {
    const org = await newOrg(app);
    const gh = await addGreenhouse(org.client);
    const dev = await addDevice(org.client, gh.greenhouseId);
    const victim = await addDevice(org.client, gh.greenhouseId);
    const stop = await startMqtt({ info() {}, warn() {}, error() {} });
    const url = `mqtt://127.0.0.1:${mqttState.tcpPort}`;
    try {
      // Wrong key → connection refused.
      const refused = await new Promise<string>((resolve) => {
        const c = mqtt.connect(url, { username: dev.uid, password: 'vd_wrong', reconnectPeriod: 0, connectTimeout: 4000 });
        c.on('error', (err) => { c.end(true); resolve(err.message); });
        c.on('connect', () => { c.end(true); resolve('connected'); });
      });
      expect(refused).toMatch(/not authorized|bad user|Connection refused/i);

      const client = await mqtt.connectAsync(url, { clientId: `t-${dev.uid}`, username: dev.uid, password: dev.key, reconnectPeriod: 0 });
      await client.publishAsync(`gh/${dev.uid}/telemetry`, JSON.stringify({ readings: [{ metric: 'air_temperature', value: 21.7 }, { metric: 'humidity', value: 66 }] }), { qos: 1 });
      const stored = await until(async () => {
        const s = await sensorOf(dev.id, 'air_temperature');
        return s?.last_value === 21.7 ? s : null;
      });
      expect(stored.last_quality).toBe('good');
      expect((await q1(`SELECT source FROM measurements WHERE sensor_id = $1`, [stored.id])).source).toBe('mqtt');
      expect((await q1('SELECT is_online, last_transport FROM devices WHERE id = $1', [dev.id]))).toEqual({ is_online: true, last_transport: 'mqtt' });

      // Publishing on another device's topic is refused: nothing is stored for the victim.
      await client.publishAsync(`gh/${victim.uid}/telemetry`, JSON.stringify(reading('air_temperature', 99)), { qos: 0 }).catch(() => undefined);
      await wait(400);
      expect(await sensorOf(victim.id, 'air_temperature')).toBeUndefined();
      await client.endAsync(true).catch(() => undefined);
    } finally {
      await stop();
    }
  });
});

describe('application restart', () => {
  it('keeps sessions, measurements, open alerts and pending alert delays across a restart', async () => {
    const first = await getApp();
    const org = await newOrg(first);
    const gh = await addGreenhouse(org.client);
    const quick = await addDevice(org.client, gh.greenhouseId);
    const slow = await addDevice(org.client, gh.greenhouseId);
    await setThreshold(org.client, gh.greenhouseId, { metricKey: 'air_temperature', warnMax: 28 });
    await setThreshold(org.client, gh.greenhouseId, { metricKey: 'humidity', warnMax: 80, delaySeconds: 300 });
    await send(first, quick, reading('air_temperature', 31));
    // Humidity excursion started 6 minutes ago, still inside its 5-minute delay when first seen.
    await send(first, slow, reading('humidity', 90, new Date(Date.now() - 6 * 60_000).toISOString()));
    const before = await activeAlerts(org.client, gh.greenhouseId);
    expect(before.map((a: any) => a.kind)).toEqual(['threshold_high']);
    await first.close();                                    // ── the server goes down ──

    const second = await getApp();                          // ── and comes back ──
    try {
      const client = new Client(second);
      client.cookie = org.client.cookie;
      expect((await client.get('/auth/me')).status).toBe(200);                       // session survived
      const after = await activeAlerts(client, gh.greenhouseId);
      expect(after.map((a: any) => a.id)).toEqual(before.map((a: any) => a.id));     // alert survived
      await send(second, quick, reading('air_temperature', 31.5, new Date(Date.now() + 1000).toISOString()));
      expect((await activeAlerts(client, gh.greenhouseId)).length).toBe(1);          // still deduplicated
      // The pending delay was persisted: the next abnormal reading completes it and raises the alert.
      await send(second, slow, reading('humidity', 91));
      const kinds = (await activeAlerts(client, gh.greenhouseId)).map((a: any) => `${a.kind}:${a.metric_key}`).sort();
      expect(kinds).toEqual(['threshold_high:air_temperature', 'threshold_high:humidity']);
      expect((await new Client(second).post('/auth/login', { email: org.email, password: PASSWORD })).status).toBe(200);
    } finally {
      await second.close();
    }
  });
});

describe('reports and retention', () => {
  it('computes statistics, time outside limits, availability and exports', async () => {
    const org = await newOrg(app);
    const gh = await addGreenhouse(org.client);
    const dev = await addDevice(org.client, gh.greenhouseId, { reportIntervalS: 60 });
    await setThreshold(org.client, gh.greenhouseId, { metricKey: 'air_temperature', warnMin: 18, warnMax: 28, critMax: 34 });
    // 60 one-minute readings ending two minutes ago: 30 normal (24 °C), 20 high (30 °C), 10 critical (36 °C).
    const start = Date.now() - 62 * 60_000;
    for (let i = 0; i < 60; i++) {
      await send(app, dev, reading('air_temperature', i < 30 ? 24 : i < 50 ? 30 : 36, new Date(start + i * 60_000).toISOString()));
    }
    const range = `from=${new Date(start - 60_000).toISOString()}&to=${new Date().toISOString()}`;
    const base = `metric=air_temperature&greenhouseIds=${gh.greenhouseId}&${range}`;

    const series = (await org.client.get(`/measurements/series?${base}`)).body;
    expect(series.source).toBe('raw');
    expect(series.series[0].points.length).toBe(60);
    expect(series.series[0].unit).toBe('°C');

    const report = (await org.client.get(`/reports/summary?${base}&period=day`)).body;
    const stat = report.statistics[0];
    expect(stat).toMatchObject({ count: 60, min: 24, max: 36 });
    expect(stat.avg).toBeCloseTo((30 * 24 + 20 * 30 + 10 * 36) / 60, 5);
    // 59 intervals of one minute are observed; 29.x of them abnormal, 9 of them critical.
    expect(stat.observedSeconds).toBe(59 * 60);
    expect(stat.outsideSeconds).toBe(29 * 60);
    expect(stat.criticalSeconds).toBe(9 * 60);
    expect(stat.outsidePct).toBeCloseTo((29 / 59) * 100, 5);
    expect(stat.availabilityPct).toBeGreaterThan(90);
    expect(report.periods[0].rows.reduce((n: number, r: any) => n + r.count, 0)).toBe(60);
    expect(report.alerts.totals.total).toBeGreaterThanOrEqual(1);
    expect(report.alerts.byKind[0]).toMatchObject({ kind: 'threshold_high', metric_key: 'air_temperature' });

    const csv = await org.client.get(`/reports/export?format=csv&${base}`);
    expect(csv.raw.headers['content-type']).toContain('text/csv');
    expect(csv.raw.headers['content-disposition']).toContain('attachment');
    const lines = csv.raw.body.trim().split('\r\n');
    expect(lines.length).toBe(61);
    expect(lines[0]).toContain('recorded_at,farm,greenhouse,sensor,metric,unit,value,quality,source');

    const xlsx = await org.client.get(`/reports/export?format=xlsx&${base}`);
    expect(xlsx.raw.headers['content-type']).toContain('spreadsheetml');
    expect(xlsx.raw.rawPayload.subarray(0, 2).toString()).toBe('PK');          // a real zip container
    expect(xlsx.raw.rawPayload.length).toBeGreaterThan(5000);

    expect((await org.client.get(`/measurements/series?metric=air_temperature&greenhouseIds=${gh.greenhouseId}&from=2026-01-02&to=2026-01-01`)).status).toBe(400);
  });

  it('runs retention and partition maintenance without touching recent data', async () => {
    const org = await newOrg(app);
    const dev = await addDevice(org.client, (await addGreenhouse(org.client)).greenhouseId);
    await send(app, dev, reading('humidity', 55));
    await q(`INSERT INTO audit_logs (org_id, action, occurred_at) VALUES ($1, 'test.ancient', now() - interval '5 years')`, [org.orgId]);
    await runMaintenance();
    expect((await q1(`SELECT count(*)::int AS c FROM audit_logs WHERE action = 'test.ancient'`)).c).toBe(0);
    const s = await sensorOf(dev.id, 'humidity');
    expect((await q1('SELECT count(*)::int AS c FROM measurements WHERE sensor_id = $1', [s.id])).c).toBe(1);
    const parts = await q(`SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent WHERE p.relname = 'measurements'`);
    expect(parts.length).toBeGreaterThan(12);
    // Rows land in a monthly partition, not in the catch-all default partition.
    expect((await q1('SELECT count(*)::int AS c FROM measurements_default')).c).toBe(0);
  });
});

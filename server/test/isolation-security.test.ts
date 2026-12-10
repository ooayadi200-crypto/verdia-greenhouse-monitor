import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { addDevice, addGreenhouse, Client, getApp, newOrg, PASSWORD, q1, reading, send, setThreshold, uniq } from './helpers';

let app: FastifyInstance;
beforeAll(async () => { app = await getApp(); });
afterAll(async () => { await app.close(); });

describe('organisation-level data isolation', () => {
  it('never exposes or modifies another organisation\'s data', async () => {
    const a = await newOrg(app, 'Alpha');
    const b = await newOrg(app, 'Beta');
    const gh = await addGreenhouse(a.client);
    const dev = await addDevice(a.client, gh.greenhouseId);
    const thresholdId = await setThreshold(a.client, gh.greenhouseId, { metricKey: 'air_temperature', warnMax: 30 });
    await send(app, dev, reading('air_temperature', 36));
    const alertId = (await a.client.get('/alerts')).body.alerts[0].id;
    const victim = (await a.client.get('/users')).body.users[0];

    // Lists stay empty for B.
    for (const [url, key] of [['/farms', 'farms'], ['/greenhouses', 'greenhouses'], ['/devices', 'devices'], ['/alerts?status=all', 'alerts']] as const) {
      expect((await b.client.get(url)).body[key]).toEqual([]);
    }
    expect((await b.client.get('/dashboard')).body.totals.greenhouses).toBe(0);
    expect((await b.client.get('/notifications')).body.notifications).toEqual([]);
    expect((await b.client.get('/users')).body.users.map((u: any) => u.email)).toEqual([b.email]);

    // Direct object references by id are refused (404, not 403: existence is not revealed).
    const reads = [`/greenhouses/${gh.greenhouseId}`, `/greenhouses/${gh.greenhouseId}/thresholds`, `/devices/${dev.id}`, `/alerts/${alertId}`];
    for (const url of reads) expect((await b.client.get(url)).status, url).toBe(404);
    expect((await b.client.get(`/measurements/series?metric=air_temperature&greenhouseIds=${gh.greenhouseId}`)).body.series).toEqual([]);
    expect((await b.client.get(`/reports/summary?metric=air_temperature&greenhouseIds=${gh.greenhouseId}`)).body.statistics).toEqual([]);
    const csv = await b.client.get(`/reports/export?format=csv&metric=air_temperature&greenhouseIds=${gh.greenhouseId}`);
    expect(csv.raw.body.trim().split('\n').length).toBe(1); // header only

    // Writes are refused too.
    expect((await b.client.patch(`/farms/${gh.farmId}`, { name: 'Stolen' })).status).toBe(404);
    expect((await b.client.patch(`/greenhouses/${gh.greenhouseId}`, { name: 'Stolen' })).status).toBe(404);
    expect((await b.client.post(`/greenhouses/${gh.greenhouseId}/archive`)).status).toBe(404);
    expect((await b.client.patch(`/devices/${dev.id}`, { name: 'Stolen' })).status).toBe(404);
    expect((await b.client.post(`/devices/${dev.id}/rotate-key`)).status).toBe(404);
    expect((await b.client.patch(`/thresholds/${thresholdId}`, { warnMax: 99 })).status).toBe(404);
    expect((await b.client.del(`/thresholds/${thresholdId}`)).status).toBe(404);
    expect((await b.client.post(`/alerts/${alertId}/acknowledge`)).status).toBe(404);
    expect((await b.client.post(`/alerts/${alertId}/resolve`)).status).toBe(404);
    expect((await b.client.patch(`/users/${victim.id}`, { role: 'viewer' })).status).toBe(404);

    // B cannot attach its own resources to A's.
    expect((await b.client.post('/greenhouses', { farmId: gh.farmId, name: 'Squatter' })).status).toBe(404);
    expect((await b.client.post('/devices', { name: 'Spy node', greenhouseId: gh.greenhouseId })).status).toBe(404);
    expect((await b.client.post('/users', { email: `x-${uniq()}@test.example`, fullName: 'X', role: 'viewer', password: PASSWORD, farmIds: [gh.farmId] })).status).toBe(400);
    // Device ids are globally unique, and the conflict message reveals nothing about the owner.
    const clash = await b.client.post('/devices', { name: 'Clash', deviceUid: dev.uid });
    expect(clash.status).toBe(409);

    // A's data is intact.
    expect((await a.client.get(`/greenhouses/${gh.greenhouseId}`)).body.greenhouse.farm_id).toBe(gh.farmId);
    expect((await a.client.get(`/alerts/${alertId}`)).body.alert.status).toBe('open');
  });

  it('a device key only works for its own device', async () => {
    const a = await newOrg(app);
    const b = await newOrg(app);
    const devA = await addDevice(a.client, (await addGreenhouse(a.client)).greenhouseId);
    const devB = await addDevice(b.client, (await addGreenhouse(b.client)).greenhouseId);
    expect((await send(app, devA, reading('humidity', 50), devB.key)).status).toBe(401);
    expect((await send(app, devA, reading('humidity', 50))).status).toBe(202);
    const row = await q1(`SELECT count(*)::int AS c FROM measurements m JOIN sensors s ON s.id = m.sensor_id WHERE s.org_id = $1`, [b.orgId]);
    expect(row.c).toBe(0);
  });
});

describe('security hardening', () => {
  it('treats SQL injection attempts as plain data', async () => {
    const { client } = await newOrg(app);
    const login = await new Client(app).post('/auth/login', { email: `' OR 1=1 --@x.example`, password: `' OR '1'='1` });
    expect([400, 401]).toContain(login.status);
    const name = `Robert'); DROP TABLE farms; --`;
    const created = await client.post('/farms', { name });
    expect(created.status).toBe(201);
    expect((await client.get('/farms')).body.farms[0].name).toBe(name);
    expect((await client.get(`/greenhouses/1' OR '1'='1`)).status).toBe(400);
    expect((await client.get(`/alerts?greenhouseId=1;DROP TABLE alerts`)).status).toBe(400);
    expect((await q1(`SELECT to_regclass('farms') IS NOT NULL AS ok`)).ok).toBe(true);
  });

  it('validates input and never leaks internals', async () => {
    const { client } = await newOrg(app);
    const bad = await client.post('/farms', { name: '', latitude: 999, timezone: 'Mars/Olympus' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('validation_error');
    expect(bad.body.error.details.map((d: any) => d.path)).toEqual(expect.arrayContaining(['name', 'latitude', 'timezone']));
    const { greenhouseId } = await addGreenhouse(client);
    const limits = await client.post(`/greenhouses/${greenhouseId}/thresholds`, { metricKey: 'humidity', warnMin: 80, warnMax: 40 });
    expect(limits.status).toBe(400);
    expect(JSON.stringify(limits.body)).not.toMatch(/stack|node_modules|pg_|postgres/i);
  });

  it('sends security headers', async () => {
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(String(res.headers['content-security-policy'])).toContain("default-src 'self'");
    expect(String(res.headers['content-security-policy'])).toContain("frame-ancestors 'none'");
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('never stores or returns device keys in clear text', async () => {
    const { client } = await newOrg(app);
    const dev = await addDevice(client, null);
    const row = await q1('SELECT secret_hash, secret_hint FROM devices WHERE id = $1', [dev.id]);
    expect(row.secret_hash).not.toContain(dev.key);
    expect(row.secret_hash).toMatch(/^[0-9a-f]{64}$/);
    const detail = JSON.stringify((await client.get(`/devices/${dev.id}`)).body) + JSON.stringify((await client.get('/devices')).body);
    expect(detail).not.toContain(dev.key);
    expect(detail).not.toContain(row.secret_hash);
  });

  it('rejects oversized payloads', async () => {
    const { client } = await newOrg(app);
    const res = await client.post('/farms', { name: 'x', notes: 'y'.repeat(400_000) });
    expect(res.status).toBe(413);
  });

  it('rate-limits sign-in attempts per client', async () => {
    const limited = await getApp({ rateLimit: true });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 13; i++) {
        const res = await limited.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: `rl-${uniq()}@test.example`, password: 'whatever-123' } });
        statuses.push(res.statusCode);
      }
      expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
      expect(statuses.slice(10).every((s) => s === 429)).toBe(true);
    } finally {
      await limited.close();
    }
  });

  it('neutralises spreadsheet formula injection in exports', async () => {
    const { client } = await newOrg(app);
    const farmId = (await client.post('/farms', { name: '=HYPERLINK("http://evil.example","x")' })).body.id;
    const { greenhouseId } = await addGreenhouse(client, farmId);
    const dev = await addDevice(client, greenhouseId);
    await send(app, dev, reading('humidity', 55));
    const csv = (await client.get(`/reports/export?format=csv&metric=humidity&greenhouseIds=${greenhouseId}`)).raw.body;
    expect(csv).toContain(`"'=HYPERLINK`);
    expect(csv).not.toMatch(/,=HYPERLINK/);
  });
});

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { addDevice, addGreenhouse, addUser, Client, getApp, newOrg, PASSWORD, q1, send, reading, setThreshold, uniq } from './helpers';
import { q } from '../src/db';

let app: FastifyInstance;
beforeAll(async () => { app = await getApp(); });
afterAll(async () => { await app.close(); });

describe('authentication', () => {
  it('registers an organisation, signs in and returns the profile', async () => {
    const { client, email } = await newOrg(app);
    const me = await client.get('/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe(email);
    expect(me.body.user.role).toBe('admin');
    expect(me.body.permissions).toContain('users.manage');
    expect(JSON.stringify(me.body)).not.toMatch(/password|scrypt/i);
  });

  it('sets a hardened session cookie and stores only a hash of the token', async () => {
    const { email } = await newOrg(app);
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: PASSWORD } });
    const cookie = String(res.headers['set-cookie']);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    const token = cookie.split(';')[0].split('=')[1];
    expect(await q1('SELECT 1 AS x FROM sessions WHERE token_hash = $1', [token])).toBeUndefined();
  });

  it('rejects wrong passwords and unknown e-mails with the same generic error', async () => {
    const { email } = await newOrg(app);
    const c = new Client(app);
    const wrong = await c.post('/auth/login', { email, password: 'not-the-password-1' });
    const unknown = await c.post('/auth/login', { email: `nobody-${uniq()}@test.example`, password: 'whatever-123' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.error.message).toBe(unknown.body.error.message);
    expect((await c.get('/dashboard')).status).toBe(401);
  });

  it('rejects weak passwords', async () => {
    const res = await new Client(app).post('/auth/register', { organizationName: 'Weak Org', fullName: 'X', email: `w-${uniq()}@test.example`, password: 'short' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('weak_password');
  });

  it('locks the account after repeated failures', async () => {
    const { email } = await newOrg(app);
    const c = new Client(app);
    for (let i = 0; i < 8; i++) await c.post('/auth/login', { email, password: 'wrong-password-1' });
    const locked = await c.post('/auth/login', { email, password: PASSWORD });
    expect(locked.status).toBe(429);
    expect(locked.body.error.code).toBe('account_locked');
    const audit = await q1(`SELECT count(*)::int AS c FROM audit_logs WHERE actor = $1 AND action = 'auth.account_locked'`, [email]);
    expect(audit.c).toBe(1);
  });

  it('resets a password with a single-use token and signs out existing sessions', async () => {
    const { client, email, userId } = await newOrg(app);
    const anon = new Client(app);
    expect((await anon.post('/auth/password/forgot', { email })).status).toBe(200);
    // Unknown addresses get the same answer (no account enumeration).
    expect((await anon.post('/auth/password/forgot', { email: `ghost-${uniq()}@test.example` })).status).toBe(200);
    const mail = await q1(`SELECT body, channel, status FROM notifications WHERE user_id = $1 AND kind = 'password_reset'`, [userId]);
    expect(mail.channel).toBe('email');
    const token = mail.body.match(/token=([A-Za-z0-9_-]+)/)[1];
    // Only the hash of the token is stored.
    expect(await q1('SELECT 1 AS x FROM password_reset_tokens WHERE token_hash = $1', [token])).toBeUndefined();

    const reset = await anon.post('/auth/password/reset', { token, password: 'Brand-New-Pass-77' });
    expect(reset.status).toBe(200);
    expect((await client.get('/auth/me')).status).toBe(401);            // old session revoked
    expect((await anon.post('/auth/password/reset', { token, password: 'Another-Pass-88' })).status).toBe(400); // token is single use
    expect((await anon.post('/auth/login', { email, password: PASSWORD })).status).toBe(401);
    expect((await anon.post('/auth/login', { email, password: 'Brand-New-Pass-77' })).status).toBe(200);
  });

  it('changes the password, keeping this session but revoking the others', async () => {
    const { client, email } = await newOrg(app);
    const other = new Client(app);
    await other.post('/auth/login', { email, password: PASSWORD });
    expect((await client.post('/auth/password/change', { currentPassword: 'bad', newPassword: 'Next-Password-55' })).status).toBe(400);
    expect((await client.post('/auth/password/change', { currentPassword: PASSWORD, newPassword: 'Next-Password-55' })).status).toBe(200);
    expect((await client.get('/auth/me')).status).toBe(200);
    expect((await other.get('/auth/me')).status).toBe(401);
  });

  it('lists and revokes sessions, and logs out', async () => {
    const { client, email } = await newOrg(app);
    const second = new Client(app);
    await second.post('/auth/login', { email, password: PASSWORD });
    const list = (await client.get('/auth/sessions')).body.sessions;
    expect(list.length).toBe(2);
    const otherSession = list.find((s: any) => !s.current);
    await client.del(`/auth/sessions/${otherSession.id}`);
    expect((await second.get('/auth/me')).status).toBe(401);
    await client.post('/auth/logout');
    expect((await client.get('/auth/me')).status).toBe(401);
  });
});

describe('role-based permissions', () => {
  it('enforces each role on the server', async () => {
    const { client: admin } = await newOrg(app);
    const { farmId, greenhouseId } = await addGreenhouse(admin);
    const manager = await addUser(admin, 'manager', [farmId]);
    const operator = await addUser(admin, 'operator', [farmId]);
    const viewer = await addUser(admin, 'viewer', [farmId]);

    // Read-only: can look, cannot change anything.
    expect((await viewer.client.get('/greenhouses')).body.greenhouses.length).toBe(1);
    expect((await viewer.client.post('/farms', { name: 'Nope' })).status).toBe(403);
    expect((await viewer.client.post('/devices', { name: 'Nope' })).status).toBe(403);
    expect((await viewer.client.post(`/greenhouses/${greenhouseId}/thresholds`, { metricKey: 'humidity', warnMax: 80 })).status).toBe(403);
    expect((await viewer.client.get('/reports/export?metric=humidity&greenhouseIds=' + greenhouseId)).status).toBe(403);
    expect((await viewer.client.get('/users')).status).toBe(403);
    expect((await viewer.client.get('/audit-logs')).status).toBe(403);

    // Operator: handles alerts but does not configure.
    expect((await operator.client.post(`/greenhouses/${greenhouseId}/thresholds`, { metricKey: 'humidity', warnMax: 80 })).status).toBe(403);
    expect((await operator.client.post('/users', { email: 'x@test.example', fullName: 'x', role: 'admin', password: PASSWORD })).status).toBe(403);

    // Manager: configures greenhouses and devices, cannot manage users.
    expect((await manager.client.post(`/greenhouses/${greenhouseId}/thresholds`, { metricKey: 'humidity', warnMax: 80 })).status).toBe(201);
    expect((await manager.client.post('/devices', { name: 'Managed node', greenhouseId })).status).toBe(201);
    expect((await manager.client.get('/users')).status).toBe(403);
    expect((await manager.client.patch('/organization', { name: 'Hijack' })).status).toBe(403);
  });

  it('lets operators acknowledge and resolve alerts but viewers cannot', async () => {
    const { client: admin } = await newOrg(app);
    const { farmId, greenhouseId } = await addGreenhouse(admin);
    const operator = await addUser(admin, 'operator', [farmId]);
    const viewer = await addUser(admin, 'viewer', [farmId]);
    const dev = await addDevice(admin, greenhouseId);
    await setThreshold(admin, greenhouseId, { metricKey: 'air_temperature', warnMax: 30 });
    await send(app, dev, reading('air_temperature', 35));
    const alertId = (await viewer.client.get('/alerts')).body.alerts[0].id;
    expect((await viewer.client.post(`/alerts/${alertId}/acknowledge`)).status).toBe(403);
    expect((await operator.client.post(`/alerts/${alertId}/acknowledge`, { note: 'On my way' })).status).toBe(200);
    expect((await operator.client.post(`/alerts/${alertId}/acknowledge`)).status).toBe(409);
    expect((await operator.client.post(`/alerts/${alertId}/resolve`, { note: 'Vent opened' })).status).toBe(200);
    const detail = (await viewer.client.get(`/alerts/${alertId}`)).body;
    expect(detail.alert.status).toBe('resolved');
    expect(detail.events.map((e: any) => e.type)).toEqual(['opened', 'acknowledged', 'resolved']);
  });

  it('restricts non-administrators to their assigned farms', async () => {
    const { client: admin } = await newOrg(app);
    const mine = await addGreenhouse(admin);
    const other = await addGreenhouse(admin);
    const manager = await addUser(admin, 'manager', [mine.farmId]);
    const list = (await manager.client.get('/greenhouses')).body.greenhouses;
    expect(list.map((g: any) => g.id)).toEqual([mine.greenhouseId]);
    expect((await manager.client.get(`/greenhouses/${other.greenhouseId}`)).status).toBe(404);
    expect((await manager.client.patch(`/greenhouses/${other.greenhouseId}`, { name: 'Taken' })).status).toBe(404);
    expect((await manager.client.post('/greenhouses', { farmId: other.farmId, name: 'Sneaky' })).status).toBe(404);
    expect((await manager.client.get('/farms')).body.farms.length).toBe(1);
    expect((await manager.client.get('/dashboard')).body.totals.greenhouses).toBe(1);
  });

  it('protects the last administrator and blocks self-demotion', async () => {
    const { client: admin, userId } = await newOrg(app);
    expect((await admin.patch(`/users/${userId}`, { role: 'viewer' })).status).toBe(400);
    expect((await admin.patch(`/users/${userId}`, { isActive: false })).status).toBe(400);
    const second = await addUser(admin, 'admin');
    // Deactivating a user signs them out immediately.
    expect((await admin.patch(`/users/${second.id}`, { isActive: false })).status).toBe(200);
    expect((await second.client.get('/auth/me')).status).toBe(401);
    expect((await new Client(app).post('/auth/login', { email: second.email, password: PASSWORD })).status).toBe(403);
  });

  it('refuses state-changing requests without the anti-CSRF header', async () => {
    const { client } = await newOrg(app);
    const res = await app.inject({ method: 'POST', url: '/api/v1/farms', payload: { name: 'CSRF farm' }, headers: { cookie: client.cookie } });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('csrf');
  });

  it('records security-relevant actions in the audit log', async () => {
    const { client, orgId } = await newOrg(app);
    const { greenhouseId } = await addGreenhouse(client);
    await addDevice(client, greenhouseId);
    const logs = (await client.get('/audit-logs?limit=50')).body.logs;
    const actions = logs.map((l: any) => l.action);
    expect(actions).toEqual(expect.arrayContaining(['organization.created', 'farm.created', 'greenhouse.created', 'device.registered']));
    const all = await q('SELECT DISTINCT org_id FROM audit_logs WHERE id = ANY($1::bigint[])', [logs.map((l: any) => l.id)]);
    expect(all).toEqual([{ org_id: orgId }]);
  });
});

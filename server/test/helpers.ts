import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { exec, migrate, q1 } from '../src/db';
import { loadRoles } from '../src/auth';

let ready: Promise<void> | null = null;
export async function getApp(opts: { rateLimit?: boolean } = {}): Promise<FastifyInstance> {
  ready ??= (async () => { await migrate(); await loadRoles(true); })();
  await ready;
  const app = await buildApp(opts);
  await app.ready();
  return app;
}

/** Minimal HTTP client with a cookie jar, on top of Fastify's in-process injection. */
export class Client {
  cookie = '';
  constructor(public app: FastifyInstance) {}
  async req(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await this.app.inject({
      method: method as any, url: `/api/v1${url}`, payload: body as any,
      headers: { ...(this.cookie ? { cookie: this.cookie } : {}), 'x-requested-with': 'verdia', ...headers },
    });
    const set = res.headers['set-cookie'];
    if (set) {
      const first = (Array.isArray(set) ? set[0] : set).split(';')[0];
      this.cookie = first.endsWith('=') ? '' : first;
    }
    let json: any;
    try { json = res.json(); } catch { json = undefined; }
    return { status: res.statusCode, body: json, raw: res };
  }
  get = (url: string) => this.req('GET', url);
  post = (url: string, body: unknown = {}) => this.req('POST', url, body);
  patch = (url: string, body: unknown = {}) => this.req('PATCH', url, body);
  put = (url: string, body: unknown = {}) => this.req('PUT', url, body);
  del = (url: string, body?: unknown) => this.req('DELETE', url, body);
}

let counter = 0;
export const PASSWORD = 'Correct-Horse-42';
export const uniq = () => `${Date.now().toString(36)}${(counter++).toString(36)}`;

export async function newOrg(app: FastifyInstance, label = 'Org') {
  const client = new Client(app);
  const email = `admin-${uniq()}@test.example`;
  const res = await client.post('/auth/register', { organizationName: `${label} ${uniq()}`, fullName: 'Test Admin', email, password: PASSWORD });
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`);
  const me = (await client.get('/auth/me')).body;
  return { client, email, orgId: me.organization.id as string, userId: me.user.id as string };
}

export async function addUser(admin: Client, role: string, farmIds: string[] = []) {
  const email = `${role}-${uniq()}@test.example`;
  const res = await admin.post('/users', { email, fullName: `Test ${role}`, role, password: PASSWORD, farmIds });
  if (res.status !== 201) throw new Error(`create user failed: ${JSON.stringify(res.body)}`);
  const client = new Client(admin.app);
  await client.post('/auth/login', { email, password: PASSWORD });
  return { client, email, id: res.body.id as string };
}

export async function addGreenhouse(client: Client, farmId?: string, name = 'House') {
  if (!farmId) farmId = (await client.post('/farms', { name: `Farm ${uniq()}`, timezone: 'UTC' })).body.id;
  const res = await client.post('/greenhouses', { farmId, name: `${name} ${uniq()}`, dayStart: '00:00', dayEnd: '23:59' });
  if (res.status !== 201) throw new Error(`create greenhouse failed: ${JSON.stringify(res.body)}`);
  return { farmId: farmId as string, greenhouseId: res.body.id as string };
}

export interface TestDevice { id: string; uid: string; key: string }
export async function addDevice(client: Client, greenhouseId: string | null, extra: Record<string, unknown> = {}): Promise<TestDevice> {
  const res = await client.post('/devices', { name: `Node ${uniq()}`, greenhouseId, reportIntervalS: 30, ...extra });
  if (res.status !== 201) throw new Error(`create device failed: ${JSON.stringify(res.body)}`);
  return { id: res.body.id, uid: res.body.deviceUid, key: res.body.deviceKey };
}

export async function send(app: FastifyInstance, d: TestDevice, payload: unknown, key = d.key) {
  const res = await app.inject({ method: 'POST', url: '/api/v1/ingest', payload: payload as any, headers: { 'x-device-id': d.uid, 'x-device-key': key } });
  let body: any;
  try { body = res.json(); } catch { body = undefined; }
  return { status: res.statusCode, body };
}
export const reading = (metric: string, value: unknown, ts?: unknown) => ({ ts, readings: [{ metric, value }] });

export async function setThreshold(client: Client, greenhouseId: string, body: Record<string, unknown>) {
  const res = await client.post(`/greenhouses/${greenhouseId}/thresholds`, body);
  if (res.status !== 201) throw new Error(`create threshold failed: ${JSON.stringify(res.body)}`);
  return res.body.id as string;
}
export const activeAlerts = async (client: Client, greenhouseId: string) =>
  (await client.get(`/alerts?status=active&greenhouseId=${greenhouseId}`)).body.alerts as any[];
export const sensorOf = (deviceId: string, metric: string) =>
  q1('SELECT * FROM sensors WHERE device_id = $1 AND metric_key = $2', [deviceId, metric]);
export { exec, q1 };

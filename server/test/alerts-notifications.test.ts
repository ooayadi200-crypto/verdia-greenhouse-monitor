import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { activeAlerts, addDevice, addGreenhouse, addUser, exec, getApp, newOrg, q1, reading, send, sensorOf, setThreshold } from './helpers';
import { q } from '../src/db';
import { tickOnce } from '../src/services/worker';
import { dispatchPending, providerOverrides } from '../src/services/notify';
import { computeLevel } from '../src/services/alerts';

let app: FastifyInstance;
beforeAll(async () => { app = await getApp(); });
afterAll(async () => { await app.close(); });
afterEach(() => { for (const k of Object.keys(providerOverrides)) delete (providerOverrides as any)[k]; });

const T = { warnMin: 16, warnMax: 28, critMin: 10, critMax: 34 };
async function scene(threshold: Record<string, unknown> = {}) {
  const org = await newOrg(app);
  const gh = await addGreenhouse(org.client);
  const dev = await addDevice(org.client, gh.greenhouseId);
  await setThreshold(org.client, gh.greenhouseId, { metricKey: 'air_temperature', ...T, ...threshold });
  let clock = Date.now() - 60_000;
  // Each reading is stamped one second after the previous one, in order.
  const temp = (value: number) => send(app, dev, reading('air_temperature', value, new Date((clock += 1000)).toISOString()));
  return { ...org, ...gh, dev, temp };
}
const notificationsFor = (alertId: string) => q('SELECT channel, kind, status, is_simulated, attempts FROM notifications WHERE alert_id = $1 ORDER BY created_at, channel', [alertId]);

describe('threshold classification', () => {
  const t: any = { warn_min: 16, warn_max: 28, crit_min: 10, crit_max: 34, hysteresis: 1 };
  it('classifies values and applies hysteresis only on the way back', () => {
    expect(computeLevel(22, t, 'normal')).toBe('normal');
    expect(computeLevel(28, t, 'normal')).toBe('normal');           // the limit itself is acceptable
    expect(computeLevel(28.1, t, 'normal')).toBe('warn_high');
    expect(computeLevel(34.1, t, 'warn_high')).toBe('crit_high');
    expect(computeLevel(27.5, t, 'warn_high')).toBe('warn_high');   // inside the hysteresis band: still abnormal
    expect(computeLevel(26.9, t, 'warn_high')).toBe('normal');
    expect(computeLevel(33.5, t, 'crit_high')).toBe('crit_high');
    expect(computeLevel(32.9, t, 'crit_high')).toBe('warn_high');
    expect(computeLevel(15.9, t, 'normal')).toBe('warn_low');
    expect(computeLevel(16.5, t, 'warn_low')).toBe('warn_low');
    expect(computeLevel(9.9, t, 'normal')).toBe('crit_low');
  });
});

describe('alert engine', () => {
  it('creates one alert for a threshold violation, with severity, and notifies', async () => {
    const s = await scene();
    await s.temp(22);
    expect(await activeAlerts(s.client, s.greenhouseId)).toEqual([]);
    await s.temp(30.5);
    const [alert] = await activeAlerts(s.client, s.greenhouseId);
    expect(alert).toMatchObject({ kind: 'threshold_high', severity: 'warning', status: 'open', metric_key: 'air_temperature', trigger_value: 30.5, limit_value: 28 });
    const gh = (await s.client.get(`/greenhouses/${s.greenhouseId}`)).body.greenhouse;
    expect(gh.status).toBe('warning');

    const notes = await notificationsFor(alert.id);
    expect(notes).toEqual([
      { channel: 'in_app', kind: 'alert', status: 'sent', is_simulated: false, attempts: 1 },
      { channel: 'email', kind: 'alert', status: 'pending', is_simulated: false, attempts: 0 },
    ]);
    const inbox = (await s.client.get('/notifications')).body;
    expect(inbox.unread).toBe(1);
    expect(inbox.notifications[0].title).toMatch(/Air temperature too high/);
  });

  it('deduplicates: a persisting violation never opens a second alert or re-notifies', async () => {
    const s = await scene();
    for (const v of [29, 29.5, 30, 31, 30.2, 29.9]) await s.temp(v);
    const alerts = await activeAlerts(s.client, s.greenhouseId);
    expect(alerts.length).toBe(1);
    expect(alerts[0]).toMatchObject({ trigger_value: 29, peak_value: 31, last_value: 29.9 });
    expect((await notificationsFor(alerts[0].id)).filter((n) => n.channel === 'in_app').length).toBe(1);
  });

  it('upgrades to critical (one notification) and downgrades without spamming', async () => {
    const s = await scene();
    await s.temp(29);
    await s.temp(35);
    let [alert] = await activeAlerts(s.client, s.greenhouseId);
    expect(alert.severity).toBe('critical');
    expect((await s.client.get(`/greenhouses/${s.greenhouseId}`)).body.greenhouse.status).toBe('critical');
    expect((await s.client.get('/dashboard')).body.totals).toMatchObject({ criticalAlerts: 1, greenhousesAbnormal: 1 });
    await s.temp(31);
    [alert] = await activeAlerts(s.client, s.greenhouseId);
    expect(alert.severity).toBe('warning');
    const inApp = (await notificationsFor(alert.id)).filter((n) => n.channel === 'in_app');
    expect(inApp.length).toBe(2);   // opened + became critical; the downgrade is silent
    const events = (await s.client.get(`/alerts/${alert.id}`)).body.events.map((e: any) => e.type);
    expect(events).toEqual(['opened', 'severity_changed', 'severity_changed']);
  });

  it('detects low values and recovery, with hysteresis preventing flapping', async () => {
    const s = await scene({ hysteresis: 1 });
    await s.temp(15);
    const [alert] = await activeAlerts(s.client, s.greenhouseId);
    expect(alert).toMatchObject({ kind: 'threshold_low', severity: 'warning' });
    await s.temp(16.4);                                    // back above the limit but inside the hysteresis band
    expect((await activeAlerts(s.client, s.greenhouseId)).length).toBe(1);
    await s.temp(17.2);                                    // clearly recovered
    expect(await activeAlerts(s.client, s.greenhouseId)).toEqual([]);
    const detail = (await s.client.get(`/alerts/${alert.id}`)).body;
    expect(detail.alert).toMatchObject({ status: 'resolved', resolution: 'auto' });
    expect(detail.events.map((e: any) => e.type)).toEqual(['opened', 'recovered']);
    const recovery = (await notificationsFor(alert.id)).filter((n) => n.kind === 'recovery' && n.channel === 'in_app');
    expect(recovery.length).toBe(1);
    expect((await s.client.get(`/greenhouses/${s.greenhouseId}`)).body.greenhouse.status).toBe('normal');
    // A new violation after recovery is a NEW alert: history keeps both.
    await s.temp(14);
    expect((await s.client.get(`/alerts?status=all&greenhouseId=${s.greenhouseId}`)).body.total).toBe(2);
  });

  it('honours the alert delay: brief excursions do not alert, prolonged ones do', async () => {
    const org = await newOrg(app);
    const gh = await addGreenhouse(org.client);
    const dev = await addDevice(org.client, gh.greenhouseId);
    await setThreshold(org.client, gh.greenhouseId, { metricKey: 'air_temperature', ...T, delaySeconds: 300 });
    const at = (minAgo: number, v: number) => send(app, dev, reading('air_temperature', v, new Date(Date.now() - minAgo * 60_000).toISOString()));
    await at(14, 22);
    await at(13, 30);            // excursion starts
    await at(12, 30.5);
    expect(await activeAlerts(org.client, gh.greenhouseId)).toEqual([]);
    await at(11, 24);            // back to normal before 5 minutes: nothing happened
    await at(10, 31);            // new excursion
    await at(8, 31);
    expect(await activeAlerts(org.client, gh.greenhouseId)).toEqual([]);
    await at(4.9, 31.5);         // 5.1 minutes after it started: prolonged abnormal condition
    const [alert] = await activeAlerts(org.client, gh.greenhouseId);
    expect(alert.kind).toBe('threshold_high');
    const row = await q1('SELECT first_abnormal_at, opened_at FROM alerts WHERE id = $1', [alert.id]);
    expect(new Date(row.opened_at).getTime() - new Date(row.first_abnormal_at).getTime()).toBeGreaterThan(5 * 60_000);
  });

  it('uses day/night profiles and growth-stage specific thresholds', async () => {
    const org = await newOrg(app);
    const farmId = (await org.client.post('/farms', { name: 'Stage farm', timezone: 'UTC' })).body.id;
    // Day window that can never match, so it is always "night" in this greenhouse.
    const ghId = (await org.client.post('/greenhouses', { farmId, name: 'Night house', growthStage: 'flowering', dayStart: '00:00', dayEnd: '00:00' })).body.id;
    const dev = await addDevice(org.client, ghId);
    await setThreshold(org.client, ghId, { metricKey: 'air_temperature', warnMax: 30 });                       // generic
    await setThreshold(org.client, ghId, { metricKey: 'air_temperature', profile: 'night', warnMax: 20 });    // night
    await send(app, dev, reading('air_temperature', 22));
    let [alert] = await activeAlerts(org.client, ghId);
    expect(alert.limit_value).toBe(20);                    // the night profile won
    await setThreshold(org.client, ghId, { metricKey: 'air_temperature', profile: 'night', growthStage: 'flowering', warnMax: 25 });
    await send(app, dev, reading('air_temperature', 22.5));
    expect(await activeAlerts(org.client, ghId)).toEqual([]); // stage-specific limit (25) now applies → recovered
  });

  it('skips disabled thresholds and resolves alerts when a threshold is removed', async () => {
    const s = await scene();
    await s.temp(31);
    const [alert] = await activeAlerts(s.client, s.greenhouseId);
    const thresholdId = (await s.client.get(`/greenhouses/${s.greenhouseId}/thresholds`)).body.thresholds[0].id;
    await s.client.patch(`/thresholds/${thresholdId}`, { enabled: false });
    await s.temp(32);
    expect(await activeAlerts(s.client, s.greenhouseId)).toEqual([]);
    expect((await q1('SELECT status FROM alerts WHERE id = $1', [alert.id])).status).toBe('resolved');
  });

  it('acknowledged alerts stop reminders; manual resolution is recorded', async () => {
    const s = await scene({ reminderMinutes: 10, escalateAfterMinutes: 30 });
    await s.temp(31);
    const [alert] = await activeAlerts(s.client, s.greenhouseId);
    await s.client.post(`/alerts/${alert.id}/acknowledge`, { note: 'Checking the vents' });
    await exec(`UPDATE alerts SET opened_at = now() - interval '2 hours', last_notified_at = now() - interval '2 hours' WHERE id = $1`, [alert.id]);
    await tickOnce();
    const row = await q1('SELECT reminder_count, escalated_at, status, ack_note FROM alerts WHERE id = $1', [alert.id]);
    expect(row).toMatchObject({ reminder_count: 0, escalated_at: null, status: 'acknowledged', ack_note: 'Checking the vents' });
  });
});

describe('device-health alerts', () => {
  it('detects a disconnected sensor node and recovers when it reports again', async () => {
    const s = await scene();
    await s.temp(22);
    await exec(`UPDATE devices SET last_seen_at = now() - interval '10 minutes' WHERE id = $1`, [s.dev.id]);
    await tickOnce();
    const [alert] = await activeAlerts(s.client, s.greenhouseId);
    expect(alert).toMatchObject({ kind: 'device_offline', severity: 'critical' });
    expect((await s.client.get(`/greenhouses/${s.greenhouseId}`)).body.devices[0].is_online).toBe(false);
    expect((await s.client.get('/dashboard')).body.totals.devicesOffline).toBe(1);
    await tickOnce();                                           // still offline: no duplicate alert
    expect((await activeAlerts(s.client, s.greenhouseId)).length).toBe(1);

    await s.temp(22.5);                                         // the node is back
    expect(await activeAlerts(s.client, s.greenhouseId)).toEqual([]);
    const history = (await s.client.get(`/devices/${s.dev.id}`)).body.connections.map((c: any) => c.event);
    expect(history.slice(0, 3)).toEqual(['online', 'offline', 'online']);
  });

  it('raises and clears low-battery alerts', async () => {
    const s = await scene();
    await send(app, s.dev, { battery: 18 });
    let [alert] = await activeAlerts(s.client, s.greenhouseId);
    expect(alert).toMatchObject({ kind: 'low_battery', severity: 'warning', last_value: 18 });
    await send(app, s.dev, { ts: new Date(Date.now() + 1000).toISOString(), battery: 8 });
    [alert] = await activeAlerts(s.client, s.greenhouseId);
    expect(alert.severity).toBe('critical');
    await send(app, s.dev, { ts: new Date(Date.now() + 2000).toISOString(), battery: 95 });  // battery replaced
    expect(await activeAlerts(s.client, s.greenhouseId)).toEqual([]);
  });

  it('flags a sensor that keeps sending invalid data, then clears it', async () => {
    const s = await scene();
    for (let i = 0; i < 2; i++) await send(app, s.dev, reading('humidity', 250));
    expect(await activeAlerts(s.client, s.greenhouseId)).toEqual([]);
    await send(app, s.dev, reading('humidity', 'ERR'));
    const [alert] = await activeAlerts(s.client, s.greenhouseId);
    expect(alert).toMatchObject({ kind: 'invalid_data', metric_key: 'humidity' });
    await send(app, s.dev, reading('humidity', 250));          // more garbage: still one alert
    expect((await activeAlerts(s.client, s.greenhouseId)).length).toBe(1);
    await send(app, s.dev, reading('humidity', 61));
    expect(await activeAlerts(s.client, s.greenhouseId)).toEqual([]);
  });

  it('detects missing measurements from one sensor while the node is still online', async () => {
    const s = await scene();
    await send(app, s.dev, { readings: [{ metric: 'air_temperature', value: 22 }, { metric: 'humidity', value: 60 }] });
    const humidity = await sensorOf(s.dev.id, 'humidity');
    await exec(`UPDATE sensors SET last_received_at = now() - interval '30 minutes' WHERE id = $1`, [humidity.id]);
    await tickOnce();
    const [alert] = await activeAlerts(s.client, s.greenhouseId);
    expect(alert).toMatchObject({ kind: 'missing_data', metric_key: 'humidity', sensor_id: humidity.id });
    await send(app, s.dev, reading('humidity', 62));
    expect(await activeAlerts(s.client, s.greenhouseId)).toEqual([]);
  });
});

describe('notifications', () => {
  it('marks deliveries as simulated when no provider credentials are configured', async () => {
    const s = await scene();
    await s.temp(31);
    const [alert] = await activeAlerts(s.client, s.greenhouseId);
    await dispatchPending(100);
    const email = (await notificationsFor(alert.id)).find((n) => n.channel === 'email');
    expect(email).toMatchObject({ status: 'simulated', is_simulated: true, attempts: 1 });
    const deliveries = (await s.client.get(`/alerts/${alert.id}`)).body.deliveries;
    expect(deliveries.find((d: any) => d.channel === 'email').is_simulated).toBe(true);
    expect((await s.client.get('/notifications/preferences')).body.channels.email.mode).toBe('simulated');
  });

  it('retries failed deliveries with back-off and tracks every attempt', async () => {
    const s = await scene();
    let calls = 0;
    providerOverrides.email = async () => {
      calls++;
      if (calls < 3) throw new Error('SMTP connection refused');
      return { simulated: false, provider: 'test-smtp', ref: 'msg-123' };
    };
    await s.temp(31);
    const [alert] = await activeAlerts(s.client, s.greenhouseId);
    const id = (await q1(`SELECT id FROM notifications WHERE alert_id = $1 AND channel = 'email'`, [alert.id])).id;
    const retryNow = () => exec('UPDATE notifications SET next_attempt_at = now() WHERE id = $1', [id]);

    await dispatchPending(100);
    let n = await q1('SELECT status, attempts, last_error, next_attempt_at > now() AS backoff FROM notifications WHERE id = $1', [id]);
    expect(n).toMatchObject({ status: 'pending', attempts: 1, last_error: 'SMTP connection refused', backoff: true });
    await dispatchPending(100);                         // still backing off: not retried yet
    expect(calls).toBe(1);
    await retryNow(); await dispatchPending(100);
    await retryNow(); await dispatchPending(100);
    n = await q1('SELECT status, attempts, is_simulated FROM notifications WHERE id = $1', [id]);
    expect(n).toEqual({ status: 'sent', attempts: 3, is_simulated: false });
    const attempts = await q('SELECT attempt_no, status, provider_ref FROM notification_attempts WHERE notification_id = $1 ORDER BY attempt_no', [id]);
    expect(attempts).toEqual([
      { attempt_no: 1, status: 'failed', provider_ref: null }, { attempt_no: 2, status: 'failed', provider_ref: null },
      { attempt_no: 3, status: 'success', provider_ref: 'msg-123' },
    ]);
  });

  it('gives up after the maximum number of attempts', async () => {
    const s = await scene();
    providerOverrides.email = async () => { throw new Error('mailbox unavailable'); };
    await s.temp(31);
    const [alert] = await activeAlerts(s.client, s.greenhouseId);
    const id = (await q1(`SELECT id FROM notifications WHERE alert_id = $1 AND channel = 'email'`, [alert.id])).id;
    for (let i = 0; i < 6; i++) { await exec('UPDATE notifications SET next_attempt_at = now() WHERE id = $1', [id]); await dispatchPending(100); }
    expect(await q1('SELECT status, attempts FROM notifications WHERE id = $1', [id])).toEqual({ status: 'failed', attempts: 5 });
  });

  it('respects per-user channel preferences and severity filters', async () => {
    const s = await scene();
    const operator = await addUser(s.client, 'operator', [s.farmId]);
    await operator.client.put('/notifications/preferences', { preferences: [
      { channel: 'email', enabled: false }, { channel: 'in_app', enabled: true, minSeverity: 'critical' },
    ] });
    await s.temp(31);                                   // warning
    const [alert] = await activeAlerts(s.client, s.greenhouseId);
    const forOperator = () => q('SELECT channel, kind FROM notifications WHERE alert_id = $1 AND user_id = $2', [alert.id, operator.id]);
    expect(await forOperator()).toEqual([]);
    await s.temp(36);                                   // critical
    expect(await forOperator()).toEqual([{ channel: 'in_app', kind: 'alert' }]);
  });

  it('sends reminders for unacknowledged alerts, then escalates to managers and administrators only', async () => {
    const s = await scene({ reminderMinutes: 15, escalateAfterMinutes: 45 });
    const operator = await addUser(s.client, 'operator', [s.farmId]);
    await s.temp(31);
    const [alert] = await activeAlerts(s.client, s.greenhouseId);
    await tickOnce();
    expect((await q1('SELECT reminder_count FROM alerts WHERE id = $1', [alert.id])).reminder_count).toBe(0);   // too early
    await exec(`UPDATE alerts SET opened_at = now() - interval '50 minutes', last_notified_at = now() - interval '20 minutes' WHERE id = $1`, [alert.id]);
    await tickOnce();
    const row = await q1('SELECT reminder_count, escalated_at FROM alerts WHERE id = $1', [alert.id]);
    expect(row.reminder_count).toBe(1);
    expect(row.escalated_at).not.toBeNull();
    const kinds = async (userId: string) =>
      (await q(`SELECT kind FROM notifications WHERE alert_id = $1 AND user_id = $2 AND channel = 'in_app' ORDER BY kind`, [alert.id, userId])).map((r) => r.kind);
    expect(await kinds(s.userId)).toEqual(['alert', 'escalation', 'reminder']);
    expect(await kinds(operator.id)).toEqual(['alert', 'reminder']);   // operators are not escalation targets
    await tickOnce();                                                  // escalation happens once
    expect((await q(`SELECT 1 FROM alert_events WHERE alert_id = $1 AND type = 'escalated'`, [alert.id])).length).toBe(1);
  });

  it('caps notification floods per user and channel', async () => {
    const org = await newOrg(app);
    const gh = await addGreenhouse(org.client);
    // 14 devices breach at once; e-mails beyond the cap (12 per 10 minutes) are suppressed, not sent.
    for (let i = 0; i < 14; i++) {
      const dev = await addDevice(org.client, gh.greenhouseId);
      if (i === 0) await setThreshold(org.client, gh.greenhouseId, { metricKey: 'co2', warnMax: 1000 });
      await send(app, dev, reading('co2', 1500));
    }
    const counts = await q(`SELECT status, count(*)::int AS c FROM notifications WHERE user_id = $1 AND channel = 'email' GROUP BY status ORDER BY status`, [org.userId]);
    expect(counts).toEqual([{ status: 'pending', c: 12 }, { status: 'suppressed', c: 2 }]);
    expect((await q1(`SELECT count(*)::int AS c FROM notifications WHERE user_id = $1 AND channel = 'in_app'`, [org.userId])).c).toBe(14);
  });

  it('sends test notifications and manages the in-app inbox', async () => {
    const { client } = await newOrg(app);
    const res = await client.post('/notifications/test', { channel: 'in_app' });
    expect(res.status).toBe(200);
    expect((await client.post('/notifications/test', { channel: 'email' })).body.mode).toBe('simulated');
    let inbox = (await client.get('/notifications')).body;
    expect(inbox.unread).toBe(1);
    await client.post('/notifications/read', {});
    inbox = (await client.get('/notifications')).body;
    expect(inbox.unread).toBe(0);
    const sub = await client.post('/notifications/push-subscriptions', { endpoint: 'https://push.example/abc', keys: { p256dh: 'p'.repeat(40), auth: 'a'.repeat(16) } });
    expect(sub.status).toBe(201);
    expect((await client.get('/notifications/preferences')).body.pushSubscriptions).toBe(1);
  });
});

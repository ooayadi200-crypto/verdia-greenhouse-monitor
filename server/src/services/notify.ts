import nodemailer, { type Transporter } from 'nodemailer';
import * as webpush from 'web-push';
import { config } from '../config.js';
import { exec, q, q1, pool, type Db } from '../db.js';
import { publish } from '../bus.js';
import { alertText, word } from '../i18n.js';

export type Channel = 'in_app' | 'push' | 'email' | 'sms' | 'telegram';
export const CHANNELS: Channel[] = ['in_app', 'push', 'email', 'sms', 'telegram'];
export type NotifyKind = 'alert' | 'reminder' | 'escalation' | 'recovery';

export interface SendResult {
  /** true when no real external delivery happened (provider not configured → test mode). */
  simulated: boolean;
  provider: string;
  ref?: string;
}
interface NotificationRow {
  id: string; org_id: string; user_id: string | null; alert_id: string | null; channel: Channel; kind: string;
  title: string; body: string; data: any; destination: string | null; attempts: number; max_attempts: number; severity: string | null;
}
type Provider = (n: NotificationRow) => Promise<SendResult>;

/** Tests (and future integrations) can replace a channel's provider here. */
export const providerOverrides: Partial<Record<Channel, Provider>> = {};

// ───────────────────────── Providers ─────────────────────────
// Each provider performs a REAL delivery when its credentials are configured, and otherwise
// reports `simulated: true` so the UI and the delivery log never present a simulation as real.

let mailer: Transporter | null = null;
const emailProvider: Provider = async (n) => {
  if (!config.smtp.host) return simulated('email', n);
  if (!n.destination) throw new Error('user has no e-mail address');
  mailer ??= nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure,
    auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
  });
  const link = n.data?.url ? `\n\n${config.appUrl}${n.data.url}` : '';
  const info = await mailer.sendMail({ from: config.smtp.from, to: n.destination, subject: n.title, text: `${n.body}${link}` });
  return { simulated: false, provider: 'smtp', ref: info.messageId };
};

const smsProvider: Provider = async (n) => {
  const { accountSid, authToken, from } = config.twilio;
  if (!accountSid || !authToken || !from) return simulated('sms', n);
  if (!n.destination) throw new Error('user has no phone number');
  const res = await fetchWithTimeout(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
    method: 'POST',
    headers: {
      authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ To: n.destination, From: from, Body: `${n.title}\n${n.body}`.slice(0, 600) }),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`twilio ${res.status}: ${json.message ?? 'request failed'}`);
  return { simulated: false, provider: 'twilio', ref: json.sid };
};

const telegramProvider: Provider = async (n) => {
  if (!config.telegram.botToken) return simulated('telegram', n);
  if (!n.destination) throw new Error('user has no Telegram chat id');
  const res = await fetchWithTimeout(`https://api.telegram.org/bot${config.telegram.botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: n.destination, text: `${n.title}\n${n.body}` }),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || !json.ok) throw new Error(`telegram ${res.status}: ${json.description ?? 'request failed'}`);
  return { simulated: false, provider: 'telegram', ref: String(json.result?.message_id ?? '') };
};

const pushProvider: Provider = async (n) => {
  if (!config.vapid.publicKey || !config.vapid.privateKey) return simulated('push', n);
  const subs = await q('SELECT * FROM push_subscriptions WHERE user_id = $1', [n.user_id]);
  if (subs.length === 0) throw new PermanentError('user has no push subscription');
  const payload = JSON.stringify({ title: n.title, body: n.body, url: n.data?.url ?? '/', tag: n.alert_id ?? n.id, severity: n.severity });
  let ok = 0;
  let lastError = '';
  for (const s of subs) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, {
        vapidDetails: { subject: config.vapid.subject, publicKey: config.vapid.publicKey, privateKey: config.vapid.privateKey },
        TTL: 3600,
        urgency: n.severity === 'critical' ? 'high' : 'normal',
      });
      ok++;
      await exec('UPDATE push_subscriptions SET last_success_at = now() WHERE id = $1', [s.id]);
    } catch (err: any) {
      lastError = `${err.statusCode ?? ''} ${err.message}`.trim();
      // 404 / 410: the browser unsubscribed; forget the subscription.
      if (err.statusCode === 404 || err.statusCode === 410) await exec('DELETE FROM push_subscriptions WHERE id = $1', [s.id]);
    }
  }
  if (ok === 0) throw new Error(`push delivery failed: ${lastError}`);
  return { simulated: false, provider: 'webpush', ref: `${ok}/${subs.length} subscriptions` };
};

const providers: Record<Exclude<Channel, 'in_app'>, Provider> = {
  email: emailProvider, sms: smsProvider, telegram: telegramProvider, push: pushProvider,
};

class PermanentError extends Error {}

function simulated(channel: string, n: NotificationRow): SendResult {
  if (!config.isTest) console.log(`[notify] SIMULATED ${channel} → ${n.destination ?? n.user_id}: ${n.title}`);
  return { simulated: true, provider: `simulated-${channel}` };
}

async function fetchWithTimeout(url: string, init: RequestInit, ms = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Which channels deliver for real with the current configuration (shown in the UI). */
export function channelStatus(): Record<Channel, { configured: boolean; mode: 'live' | 'simulated' }> {
  const mk = (configured: boolean) => ({ configured, mode: configured ? ('live' as const) : ('simulated' as const) });
  return {
    in_app: mk(true),
    push: mk(Boolean(config.vapid.publicKey && config.vapid.privateKey) || Boolean(providerOverrides.push)),
    email: mk(Boolean(config.smtp.host) || Boolean(providerOverrides.email)),
    sms: mk(Boolean(config.twilio.accountSid && config.twilio.authToken && config.twilio.from) || Boolean(providerOverrides.sms)),
    telegram: mk(Boolean(config.telegram.botToken) || Boolean(providerOverrides.telegram)),
  };
}

// ───────────────────────── Creating notifications ─────────────────────────
const DEFAULT_PREFS: Record<Channel, boolean> = { in_app: true, push: true, email: true, sms: false, telegram: false };

async function maxPerWindow(db: Db): Promise<number> {
  const row = await q1<{ value: number }>(
    `SELECT value FROM system_settings WHERE org_id IS NULL AND key = 'notifications.max_per_user_per_10min'`, [], db);
  return Number(row?.value ?? 12);
}

export interface NewNotification {
  orgId: string; userId: string | null; alertId?: string | null; channel: Channel; kind: string; severity?: string | null;
  title: string; body: string; data?: Record<string, unknown>; destination?: string | null; farmId?: string | null;
}

/** Inserts one notification. In-app messages are delivered immediately; others are queued for the dispatcher. */
export async function createNotification(n: NewNotification, db: Db = pool): Promise<string> {
  if (n.channel === 'in_app') {
    const row = await q1<{ id: string }>(
      `INSERT INTO notifications (org_id, user_id, alert_id, channel, kind, severity, title, body, data, status, sent_at, attempts)
       VALUES ($1,$2,$3,'in_app',$4,$5,$6,$7,$8,'sent',now(),1) RETURNING id`,
      [n.orgId, n.userId, n.alertId ?? null, n.kind, n.severity ?? null, n.title, n.body, JSON.stringify(n.data ?? {})], db);
    await exec(
      `INSERT INTO notification_attempts (notification_id, attempt_no, provider, status) VALUES ($1, 1, 'in_app', 'success')`, [row!.id], db);
    if (n.userId) publish({ type: 'notification', orgId: n.orgId, userId: n.userId, id: row!.id, title: n.title, severity: n.severity, kind: n.kind });
    return row!.id;
  }
  // Flood protection: cap external messages per user and channel in a rolling 10-minute window.
  let status = 'pending';
  if (n.userId && n.kind !== 'password_reset' && n.kind !== 'test') {
    const recent = await q1<{ c: number }>(
      `SELECT count(*)::int AS c FROM notifications
        WHERE user_id = $1 AND channel = $2 AND status <> 'suppressed' AND created_at > now() - interval '10 minutes'`,
      [n.userId, n.channel], db);
    if ((recent?.c ?? 0) >= (await maxPerWindow(db))) status = 'suppressed';
  }
  const row = await q1<{ id: string }>(
    `INSERT INTO notifications (org_id, user_id, alert_id, channel, kind, severity, title, body, data, destination, status, last_error)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
    [n.orgId, n.userId, n.alertId ?? null, n.channel, n.kind, n.severity ?? null, n.title, n.body, JSON.stringify(n.data ?? {}),
     n.destination ?? null, status, status === 'suppressed' ? 'rate limit: too many notifications in 10 minutes' : null], db);
  return row!.id;
}

/** Fan an alert event out to every entitled user, on every channel they enabled. */
export async function notifyAlert(alertId: string, kind: NotifyKind): Promise<number> {
  const a = await q1(
    `SELECT a.*, m.unit, g.name AS greenhouse_name, g.farm_id, f.name AS farm_name, d.name AS device_name
       FROM alerts a
       LEFT JOIN metric_types m ON m.key = a.metric_key
       LEFT JOIN greenhouses g ON g.id = a.greenhouse_id
       LEFT JOIN farms f ON f.id = g.farm_id
       LEFT JOIN devices d ON d.id = a.device_id
      WHERE a.id = $1`, [alertId]);
  if (!a) return 0;
  // Recipients: administrators, plus users assigned to the farm. Alerts on unassigned devices and
  // escalations go to managers and administrators only.
  const users = await q(
    `SELECT u.id, u.email::text AS email, u.locale, u.phone, u.telegram_chat_id, r.rank,
            EXISTS (SELECT 1 FROM push_subscriptions p WHERE p.user_id = u.id) AS has_push,
            COALESCE((SELECT jsonb_object_agg(np.channel, jsonb_build_object('enabled', np.enabled, 'min', np.min_severity))
                        FROM notification_preferences np WHERE np.user_id = u.id), '{}'::jsonb) AS prefs
       FROM users u JOIN roles r ON r.key = u.role_key
      WHERE u.org_id = $1 AND u.is_active
        AND (u.role_key = 'admin'
             OR ($2::uuid IS NOT NULL AND EXISTS (SELECT 1 FROM user_farm_access x WHERE x.user_id = u.id AND x.farm_id = $2))
             OR ($2::uuid IS NULL AND r.rank >= 30))
        AND ($3::boolean IS FALSE OR r.rank >= 30)`,
    [a.org_id, a.farm_id ?? null, kind === 'escalation']);

  let created = 0;
  for (const u of users) {
    const text = alertText(u.locale, kind, a);
    for (const channel of a.notify_channels as Channel[]) {
      const pref = u.prefs[channel] ?? { enabled: DEFAULT_PREFS[channel], min: 'warning' };
      if (!pref.enabled) continue;
      if (pref.min === 'critical' && a.severity !== 'critical') continue;
      let destination: string | null = null;
      if (channel === 'email') destination = u.email;
      if (channel === 'sms') destination = u.phone;
      if (channel === 'telegram') destination = u.telegram_chat_id;
      if ((channel === 'sms' || channel === 'telegram') && !destination) continue;
      if (channel === 'push' && !u.has_push) continue;
      await createNotification({
        orgId: a.org_id, userId: u.id, alertId: a.id, channel, kind, severity: a.severity,
        title: text.title, body: text.body, destination, data: { url: `/alerts/${a.id}`, alertKind: a.kind },
      });
      created++;
    }
  }
  await exec('UPDATE alerts SET last_notified_at = now() WHERE id = $1', [alertId]);
  return created;
}

// ───────────────────────── Dispatcher (queue worker) ─────────────────────────
const BACKOFF_SECONDS = [30, 120, 600, 1800, 3600];

/** Sends queued notifications. Safe to run concurrently: rows are leased with SKIP LOCKED. */
export async function dispatchPending(limit = 25): Promise<{ sent: number; simulated: number; failed: number; retried: number }> {
  const stats = { sent: 0, simulated: 0, failed: 0, retried: 0 };
  const batch = await q<NotificationRow>(
    `UPDATE notifications SET next_attempt_at = now() + interval '2 minutes'
      WHERE id IN (SELECT id FROM notifications WHERE status = 'pending' AND next_attempt_at <= now()
                    ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED)
      RETURNING *`, [limit]);
  for (const n of batch) {
    const attemptNo = n.attempts + 1;
    const started = Date.now();
    const provider = providerOverrides[n.channel] ?? providers[n.channel as Exclude<Channel, 'in_app'>];
    try {
      const result = await provider(n);
      await exec(
        `UPDATE notifications SET status = $2, is_simulated = $3, attempts = $4, sent_at = now(), last_error = NULL WHERE id = $1`,
        [n.id, result.simulated ? 'simulated' : 'sent', result.simulated, attemptNo]);
      await exec(
        `INSERT INTO notification_attempts (notification_id, attempt_no, provider, status, is_simulated, provider_ref, duration_ms)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [n.id, attemptNo, result.provider, result.simulated ? 'simulated' : 'success', result.simulated, result.ref ?? null, Date.now() - started]);
      result.simulated ? stats.simulated++ : stats.sent++;
    } catch (err) {
      const message = String((err as Error).message ?? err).slice(0, 500);
      const giveUp = err instanceof PermanentError || attemptNo >= n.max_attempts;
      await exec(
        `UPDATE notifications SET status = $2, attempts = $3, last_error = $4,
                next_attempt_at = now() + make_interval(secs => $5) WHERE id = $1`,
        [n.id, giveUp ? 'failed' : 'pending', attemptNo, message, BACKOFF_SECONDS[Math.min(attemptNo - 1, BACKOFF_SECONDS.length - 1)]]);
      await exec(
        `INSERT INTO notification_attempts (notification_id, attempt_no, provider, status, error, duration_ms)
         VALUES ($1,$2,$3,'failed',$4,$5)`, [n.id, attemptNo, n.channel, message, Date.now() - started]);
      giveUp ? stats.failed++ : stats.retried++;
    }
  }
  return stats;
}

/** "Send me a test" from the notification settings screen. */
export async function sendTestNotification(user: { id: string; orgId: string; locale: string }, channel: Channel): Promise<string> {
  const u = await q1('SELECT email::text AS email, phone, telegram_chat_id FROM users WHERE id = $1', [user.id]);
  const destination = channel === 'email' ? u.email : channel === 'sms' ? u.phone : channel === 'telegram' ? u.telegram_chat_id : null;
  return createNotification({
    orgId: user.orgId, userId: user.id, channel, kind: 'test',
    title: word('test_title', user.locale),
    body: word('test_body', user.locale, { app: config.appName, channel }),
    destination, data: { url: '/settings' },
  });
}

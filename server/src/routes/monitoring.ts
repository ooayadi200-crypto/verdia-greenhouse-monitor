import type { FastifyInstance } from 'fastify';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import { exec, q, q1 } from '../db.js';
import { config } from '../config.js';
import { audit, getGreenhouse, requireAuth } from '../auth.js';
import { conflictOn, idParam, parse, optText, uuid, uuidList } from '../http.js';
import { badRequest, notFound } from '../util.js';
import { subscribe, type LiveEvent } from '../bus.js';
import { acknowledgeAlert, resolveAlert } from '../services/alerts.js';
import { CHANNELS, channelStatus, sendTestNotification, type Channel } from '../services/notify.js';
import { alertStatistics, dashboard, exportRows, parseRange, periodSummary, series, statistics } from '../services/reports.js';
import { metricTypes } from '../services/ingest.js';

const limit = z.number().min(-1e6).max(1e6).nullish();
const channelEnum = z.enum(CHANNELS as [Channel, ...Channel[]]);
const thresholdBody = z.object({
  metricKey: z.string().max(40),
  growthStage: optText(40),
  profile: z.enum(['all', 'day', 'night']).default('all'),
  warnMin: limit, warnMax: limit, critMin: limit, critMax: limit,
  delaySeconds: z.number().int().min(0).max(86400).default(0),
  hysteresis: z.number().min(0).max(1e6).default(0),
  reminderMinutes: z.number().int().min(0).max(10080).default(0),
  escalateAfterMinutes: z.number().int().min(0).max(10080).default(0),
  notifyChannels: z.array(channelEnum).min(1).max(5).default(['in_app', 'push', 'email']),
  enabled: z.boolean().default(true),
});

function checkLimits(t: { warnMin?: number | null; warnMax?: number | null; critMin?: number | null; critMax?: number | null }) {
  const { warnMin: a, warnMax: b, critMin: c, critMax: d } = t;
  if (a == null && b == null && c == null && d == null) throw badRequest('no_limits', 'Set at least one limit');
  if (a != null && b != null && a >= b) throw badRequest('invalid_limits', 'The minimum must be lower than the maximum');
  if (c != null && a != null && c > a) throw badRequest('invalid_limits', 'The critical minimum must not be above the warning minimum');
  if (d != null && b != null && d < b) throw badRequest('invalid_limits', 'The critical maximum must not be below the warning maximum');
  if (c != null && d != null && c >= d) throw badRequest('invalid_limits', 'The critical minimum must be lower than the critical maximum');
}

const csvCell = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  let s = v instanceof Date ? v.toISOString() : String(v);
  // Neutralise spreadsheet formula injection in user-controlled text (farm / sensor names).
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export async function monitoringRoutes(app: FastifyInstance) {
  app.get('/dashboard', { preHandler: requireAuth('farms.read') }, async (req) => dashboard(req.user!));

  // ───────── Live updates (Server-Sent Events) ─────────
  app.get('/stream', { preHandler: requireAuth('farms.read') }, (req, reply) => {
    const user = req.user!;
    // 204 tells EventSource to stop retrying; the web app then refreshes on a timer instead.
    if (!config.liveStream) return reply.code(204).send();
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    reply.raw.write(`retry: 3000\nevent: hello\ndata: ${JSON.stringify({ serverTime: new Date().toISOString() })}\n\n`);
    const visible = (e: LiveEvent) =>
      e.orgId === user.orgId && (!e.userId || e.userId === user.id) &&
      (user.farmIds === null || e.type === 'notification' || (e.farmId != null && user.farmIds.includes(e.farmId)));
    const unsubscribe = subscribe((e) => {
      if (!visible(e)) return;
      const { orgId: _o, userId: _u, ...data } = e;
      reply.raw.write(`event: ${e.type}\ndata: ${JSON.stringify(data)}\n\n`);
    });
    const ping = setInterval(() => reply.raw.write(`: ping\n\n`), 25_000);
    req.raw.on('close', () => {
      clearInterval(ping);
      unsubscribe();
    });
  });

  // ───────── Measurements ─────────
  const seriesQuery = z.object({ greenhouseIds: uuidList, metric: z.string().max(40), from: z.string().optional(), to: z.string().optional() });
  app.get('/measurements/series', { preHandler: requireAuth('farms.read') }, async (req) => {
    const query = parse(seriesQuery, req.query);
    if (query.greenhouseIds.length === 0) throw badRequest('missing_greenhouse', 'Select at least one greenhouse');
    return series(req.user!, query.greenhouseIds, query.metric, parseRange(query.from, query.to));
  });

  // ───────── Thresholds ─────────
  app.get('/greenhouses/:id/thresholds', { preHandler: requireAuth('farms.read') }, async (req) => {
    const id = idParam(req);
    await getGreenhouse(req.user!, id);
    return { thresholds: await q('SELECT t.*, m.name AS metric_name, m.unit FROM thresholds t JOIN metric_types m ON m.key = t.metric_key WHERE t.greenhouse_id = $1 ORDER BY m.sort_order, t.growth_stage NULLS FIRST, t.profile', [id]) };
  });

  app.post('/greenhouses/:id/thresholds', { preHandler: requireAuth('thresholds.manage') }, async (req, reply) => {
    const id = idParam(req);
    await getGreenhouse(req.user!, id);
    const b = parse(thresholdBody, req.body);
    checkLimits(b);
    if (!(await metricTypes()).has(b.metricKey)) throw badRequest('unknown_metric', 'Unknown measurement type');
    const row = await q1<{ id: string }>(
      `INSERT INTO thresholds (org_id, greenhouse_id, metric_key, growth_stage, profile, warn_min, warn_max, crit_min, crit_max, delay_seconds,
                               hysteresis, reminder_minutes, escalate_after_minutes, notify_channels, enabled, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
      [req.user!.orgId, id, b.metricKey, b.growthStage, b.profile, b.warnMin ?? null, b.warnMax ?? null, b.critMin ?? null, b.critMax ?? null,
       b.delaySeconds, b.hysteresis, b.reminderMinutes, b.escalateAfterMinutes, b.notifyChannels, b.enabled, req.user!.id])
      .catch((e) => conflictOn(e, 'A threshold already exists for this measurement, growth stage and profile'));
    await audit({ req }, 'threshold.created', 'threshold', row!.id, { greenhouseId: id, ...b });
    return reply.code(201).send({ id: row!.id });
  });

  async function thresholdFor(req: any, id: string) {
    const t = await q1(
      `SELECT t.* FROM thresholds t JOIN greenhouses g ON g.id = t.greenhouse_id
        WHERE t.id = $1 AND t.org_id = $2 AND ($3::uuid[] IS NULL OR g.farm_id = ANY($3::uuid[]))`, [id, req.user.orgId, req.user.farmIds]);
    if (!t) throw notFound('Threshold');
    return t;
  }
  app.patch('/thresholds/:id', { preHandler: requireAuth('thresholds.manage') }, async (req) => {
    const id = idParam(req);
    const cur = await thresholdFor(req, id);
    const raw = (req.body ?? {}) as Record<string, unknown>;
    const b = parse(thresholdBody.partial().omit({ metricKey: true }), raw);
    const has = (k: string) => Object.prototype.hasOwnProperty.call(raw, k);
    const next = {
      warnMin: has('warnMin') ? b.warnMin ?? null : cur.warn_min, warnMax: has('warnMax') ? b.warnMax ?? null : cur.warn_max,
      critMin: has('critMin') ? b.critMin ?? null : cur.crit_min, critMax: has('critMax') ? b.critMax ?? null : cur.crit_max,
    };
    checkLimits(next);
    await exec(
      `UPDATE thresholds SET growth_stage = CASE WHEN $2 THEN $3 ELSE growth_stage END, profile = COALESCE($4, profile),
              warn_min = $5, warn_max = $6, crit_min = $7, crit_max = $8, delay_seconds = COALESCE($9, delay_seconds),
              hysteresis = COALESCE($10, hysteresis), reminder_minutes = COALESCE($11, reminder_minutes),
              escalate_after_minutes = COALESCE($12, escalate_after_minutes), notify_channels = COALESCE($13, notify_channels),
              enabled = COALESCE($14, enabled), updated_by = $15, updated_at = now() WHERE id = $1`,
      [id, has('growthStage'), b.growthStage ?? null, has('profile') ? b.profile : null, next.warnMin, next.warnMax, next.critMin, next.critMax,
       has('delaySeconds') ? b.delaySeconds : null, has('hysteresis') ? b.hysteresis : null, has('reminderMinutes') ? b.reminderMinutes : null,
       has('escalateAfterMinutes') ? b.escalateAfterMinutes : null, has('notifyChannels') ? b.notifyChannels : null,
       has('enabled') ? b.enabled : null, req.user!.id]).catch((e) => conflictOn(e, 'A threshold already exists for this measurement, growth stage and profile'));
    await audit({ req }, 'threshold.updated', 'threshold', id, raw);
    return { ok: true };
  });
  app.delete('/thresholds/:id', { preHandler: requireAuth('thresholds.manage') }, async (req) => {
    const id = idParam(req);
    const t = await thresholdFor(req, id);
    await exec('DELETE FROM thresholds WHERE id = $1', [id]);
    await audit({ req }, 'threshold.deleted', 'threshold', id, { greenhouseId: t.greenhouse_id, metricKey: t.metric_key });
    return { ok: true };
  });

  // ───────── Alerts ─────────
  app.get('/alerts', { preHandler: requireAuth('alerts.read') }, async (req) => {
    const query = parse(z.object({
      status: z.enum(['active', 'open', 'acknowledged', 'resolved', 'all']).default('active'),
      severity: z.enum(['warning', 'critical']).optional(), greenhouseId: uuid.optional(), from: z.string().optional(), to: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0),
    }), req.query);
    const statuses = query.status === 'active' ? ['open', 'acknowledged'] : query.status === 'all' ? ['open', 'acknowledged', 'resolved'] : [query.status];
    const params = [req.user!.orgId, req.user!.farmIds, statuses, query.severity ?? null, query.greenhouseId ?? null,
      query.from ? new Date(query.from) : null, query.to ? new Date(query.to) : null];
    const where = `a.org_id = $1 AND ($2::uuid[] IS NULL OR g.farm_id = ANY($2::uuid[])) AND a.status = ANY($3::text[])
      AND ($4::text IS NULL OR a.severity = $4) AND ($5::uuid IS NULL OR a.greenhouse_id = $5)
      AND ($6::timestamptz IS NULL OR a.opened_at >= $6) AND ($7::timestamptz IS NULL OR a.opened_at < $7)`;
    const total = await q1<{ c: number }>(`SELECT count(*)::int AS c FROM alerts a LEFT JOIN greenhouses g ON g.id = a.greenhouse_id WHERE ${where}`, params);
    const alerts = await q(
      `SELECT a.id, a.kind, a.metric_key, a.severity, a.status, a.opened_at, a.acknowledged_at, a.resolved_at, a.resolution, a.trigger_value,
              a.peak_value, a.last_value, a.limit_value, a.reminder_count, a.escalated_at, a.greenhouse_id, a.device_id, a.sensor_id,
              g.name AS greenhouse_name, f.name AS farm_name, d.name AS device_name, m.unit, m.decimals, ack.full_name AS acknowledged_by_name
         FROM alerts a
         LEFT JOIN greenhouses g ON g.id = a.greenhouse_id LEFT JOIN farms f ON f.id = g.farm_id
         LEFT JOIN devices d ON d.id = a.device_id LEFT JOIN metric_types m ON m.key = a.metric_key
         LEFT JOIN users ack ON ack.id = a.acknowledged_by
        WHERE ${where}
        ORDER BY (a.status = 'resolved'), (a.severity = 'critical') DESC, a.opened_at DESC LIMIT $8 OFFSET $9`, [...params, query.limit, query.offset]);
    return { total: total?.c ?? 0, alerts };
  });

  app.get('/alerts/:id', { preHandler: requireAuth('alerts.read') }, async (req) => {
    const id = idParam(req);
    const alert = await q1(
      `SELECT a.*, g.name AS greenhouse_name, f.name AS farm_name, d.name AS device_name, s.name AS sensor_name, m.unit, m.decimals,
              ack.full_name AS acknowledged_by_name, res.full_name AS resolved_by_name
         FROM alerts a
         LEFT JOIN greenhouses g ON g.id = a.greenhouse_id LEFT JOIN farms f ON f.id = g.farm_id
         LEFT JOIN devices d ON d.id = a.device_id LEFT JOIN sensors s ON s.id = a.sensor_id LEFT JOIN metric_types m ON m.key = a.metric_key
         LEFT JOIN users ack ON ack.id = a.acknowledged_by LEFT JOIN users res ON res.id = a.resolved_by
        WHERE a.id = $1 AND a.org_id = $2 AND ($3::uuid[] IS NULL OR g.farm_id = ANY($3::uuid[]))`, [id, req.user!.orgId, req.user!.farmIds]);
    if (!alert) throw notFound('Alert');
    const events = await q(
      `SELECT e.id, e.type, e.occurred_at, e.data, u.full_name AS user_name FROM alert_events e LEFT JOIN users u ON u.id = e.user_id
        WHERE e.alert_id = $1 ORDER BY e.occurred_at, e.id`, [id]);
    const deliveries = await q(
      `SELECT n.id, n.channel, n.kind, n.status, n.is_simulated, n.attempts, n.last_error, n.created_at, n.sent_at, u.full_name AS user_name
         FROM notifications n LEFT JOIN users u ON u.id = n.user_id WHERE n.alert_id = $1 ORDER BY n.created_at`, [id]);
    return { alert, events, deliveries };
  });

  const noteBody = z.object({ note: optText(500) });
  app.post('/alerts/:id/acknowledge', { preHandler: requireAuth('alerts.acknowledge') }, async (req) => {
    const id = idParam(req);
    const { note } = parse(noteBody, req.body);
    await acknowledgeAlert(req.user!, id, note ?? undefined);
    await audit({ req }, 'alert.acknowledged', 'alert', id, { note });
    return { ok: true };
  });
  app.post('/alerts/:id/resolve', { preHandler: requireAuth('alerts.resolve') }, async (req) => {
    const id = idParam(req);
    const { note } = parse(noteBody, req.body);
    await resolveAlert(req.user!, id, note ?? undefined);
    await audit({ req }, 'alert.resolved', 'alert', id, { note });
    return { ok: true };
  });

  // ───────── Notifications (current user) ─────────
  app.get('/notifications', { preHandler: requireAuth() }, async (req) => {
    const query = parse(z.object({ limit: z.coerce.number().int().min(1).max(100).default(30) }), req.query);
    const rows = await q(
      `SELECT id, kind, severity, title, body, data, created_at, read_at, alert_id FROM notifications
        WHERE user_id = $1 AND channel = 'in_app' ORDER BY created_at DESC LIMIT $2`, [req.user!.id, query.limit]);
    const unread = await q1<{ c: number }>(`SELECT count(*)::int AS c FROM notifications WHERE user_id = $1 AND channel = 'in_app' AND read_at IS NULL`, [req.user!.id]);
    return { unread: unread?.c ?? 0, notifications: rows };
  });
  app.post('/notifications/read', { preHandler: requireAuth() }, async (req) => {
    const { ids } = parse(z.object({ ids: z.array(uuid).max(200).optional() }), req.body);
    await exec(`UPDATE notifications SET read_at = now() WHERE user_id = $1 AND channel = 'in_app' AND read_at IS NULL AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[]))`,
      [req.user!.id, ids ?? null]);
    return { ok: true };
  });

  app.get('/notifications/preferences', { preHandler: requireAuth() }, async (req) => {
    const rows = await q('SELECT channel, enabled, min_severity FROM notification_preferences WHERE user_id = $1', [req.user!.id]);
    const defaults: Record<string, boolean> = { in_app: true, push: true, email: true, sms: false, telegram: false };
    const push = await q1<{ c: number }>('SELECT count(*)::int AS c FROM push_subscriptions WHERE user_id = $1', [req.user!.id]);
    return {
      channels: channelStatus(),
      pushSubscriptions: push?.c ?? 0,
      preferences: CHANNELS.map((channel) => {
        const row = rows.find((r) => r.channel === channel);
        return { channel, enabled: row ? row.enabled : defaults[channel], minSeverity: row?.min_severity ?? 'warning' };
      }),
    };
  });
  app.put('/notifications/preferences', { preHandler: requireAuth() }, async (req) => {
    const { preferences } = parse(z.object({
      preferences: z.array(z.object({ channel: channelEnum, enabled: z.boolean(), minSeverity: z.enum(['warning', 'critical']).default('warning') })).max(5),
    }), req.body);
    for (const p of preferences) {
      await exec(
        `INSERT INTO notification_preferences (user_id, channel, enabled, min_severity) VALUES ($1,$2,$3,$4)
         ON CONFLICT (user_id, channel) DO UPDATE SET enabled = EXCLUDED.enabled, min_severity = EXCLUDED.min_severity`,
        [req.user!.id, p.channel, p.enabled, p.minSeverity]);
    }
    return { ok: true };
  });

  app.post('/notifications/push-subscriptions', { preHandler: requireAuth() }, async (req, reply) => {
    const b = parse(z.object({
      endpoint: z.string().url().max(1000).refine((u) => u.startsWith('https://'), 'Push endpoint must use HTTPS'),
      keys: z.object({ p256dh: z.string().min(10).max(200), auth: z.string().min(10).max(100) }),
    }), req.body);
    await exec(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`,
      [req.user!.id, b.endpoint, b.keys.p256dh, b.keys.auth, String(req.headers['user-agent'] ?? '').slice(0, 300)]);
    return reply.code(201).send({ ok: true });
  });
  app.delete('/notifications/push-subscriptions', { preHandler: requireAuth() }, async (req) => {
    const { endpoint } = parse(z.object({ endpoint: z.string().max(1000) }), req.body);
    await exec('DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2', [req.user!.id, endpoint]);
    return { ok: true };
  });
  app.post('/notifications/test', { preHandler: requireAuth(), config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const { channel } = parse(z.object({ channel: channelEnum }), req.body);
    const id = await sendTestNotification(req.user!, channel);
    return { id, mode: channelStatus()[channel].mode };
  });

  // ───────── Reports ─────────
  const reportQuery = z.object({
    greenhouseIds: uuidList, metric: z.string().max(40), from: z.string().optional(), to: z.string().optional(),
    period: z.enum(['day', 'week', 'month']).default('day'),
  });
  async function buildReport(req: any) {
    const query = parse(reportQuery, req.query);
    if (query.greenhouseIds.length === 0) throw badRequest('missing_greenhouse', 'Select at least one greenhouse');
    const range = parseRange(query.from, query.to);
    const [stats, periods, alerts] = await Promise.all([
      statistics(req.user, query.greenhouseIds, query.metric, range),
      periodSummary(req.user, query.greenhouseIds, query.metric, range, query.period),
      alertStatistics(req.user, query.greenhouseIds, range),
    ]);
    return { query, range, stats, periods, alerts };
  }
  app.get('/reports/summary', { preHandler: requireAuth('reports.read') }, async (req) => {
    const r = await buildReport(req);
    return { from: r.range.from, to: r.range.to, period: r.query.period, metric: r.query.metric, statistics: r.stats, periods: r.periods, alerts: r.alerts };
  });

  app.get('/reports/export', { preHandler: requireAuth('reports.export') }, async (req, reply) => {
    const { format } = parse(z.object({ format: z.enum(['csv', 'xlsx']).default('csv') }), req.query);
    const r = await buildReport(req);
    const rows = await exportRows(req.user!, r.query.greenhouseIds, [r.query.metric], r.range, format === 'csv' ? 200_000 : 50_000);
    await audit({ req }, 'report.exported', 'report', null, { format, metric: r.query.metric, rows: rows.length, from: r.range.from, to: r.range.to });
    const stamp = `${r.range.from.toISOString().slice(0, 10)}_${r.range.to.toISOString().slice(0, 10)}`;
    if (format === 'csv') {
      const header = ['recorded_at', 'farm', 'greenhouse', 'sensor', 'metric', 'unit', 'value', 'quality', 'source'];
      const lines = [header.join(',')];
      for (const row of rows) lines.push(header.map((h) => csvCell(row[h])).join(','));
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="measurements_${r.query.metric}_${stamp}.csv"`)
        .send('﻿' + lines.join('\r\n'));
    }
    const wb = new ExcelJS.Workbook();
    wb.created = new Date();
    const safe = (v: unknown) => (typeof v === 'string' && /^[=+\-@]/.test(v) ? `'${v}` : v);
    const sheet = (name: string, columns: Array<{ header: string; key: string; width?: number }>, data: any[]) => {
      const ws = wb.addWorksheet(name);
      ws.columns = columns.map((c) => ({ width: 18, ...c }));
      ws.getRow(1).font = { bold: true };
      for (const d of data) ws.addRow(Object.fromEntries(columns.map((c) => [c.key, safe(d[c.key])])));
      ws.views = [{ state: 'frozen', ySplit: 1 }];
    };
    sheet('Summary', [
      { header: 'Farm', key: 'farmName' }, { header: 'Greenhouse', key: 'greenhouseName' }, { header: 'Sensor', key: 'sensorName', width: 30 },
      { header: 'Unit', key: 'unit', width: 10 }, { header: 'Readings', key: 'count', width: 10 }, { header: 'Minimum', key: 'min', width: 10 },
      { header: 'Average', key: 'avg', width: 10 }, { header: 'Maximum', key: 'max', width: 10 }, { header: 'Outside limits (%)', key: 'outsidePct' },
      { header: 'Outside limits (h)', key: 'outsideHours' }, { header: 'Critical (h)', key: 'criticalHours' }, { header: 'Availability (%)', key: 'availabilityPct' },
    ], r.stats.map((s) => ({ ...s, outsideHours: s.outsideSeconds == null ? null : s.outsideSeconds / 3600, criticalHours: s.criticalSeconds == null ? null : s.criticalSeconds / 3600 })));
    sheet(`By ${r.query.period}`, [
      { header: 'Period', key: 'period' }, { header: 'Farm', key: 'farmName' }, { header: 'Greenhouse', key: 'greenhouseName' }, { header: 'Sensor', key: 'sensorName', width: 30 },
      { header: 'Readings', key: 'count', width: 10 }, { header: 'Minimum', key: 'min', width: 10 }, { header: 'Average', key: 'avg', width: 10 }, { header: 'Maximum', key: 'max', width: 10 },
    ], r.periods.flatMap((p) => p.rows.map((row: any) => ({ ...row, farmName: p.farmName, greenhouseName: p.greenhouseName, sensorName: p.sensorName }))));
    sheet('Alerts per day', [{ header: 'Day', key: 'day' }, { header: 'Critical', key: 'critical' }, { header: 'Warning', key: 'warning' }], r.alerts.byDay);
    sheet('Measurements', [
      { header: 'Recorded at (UTC)', key: 'recorded_at', width: 24 }, { header: 'Farm', key: 'farm' }, { header: 'Greenhouse', key: 'greenhouse' },
      { header: 'Sensor', key: 'sensor', width: 30 }, { header: 'Metric', key: 'metric' }, { header: 'Unit', key: 'unit', width: 10 },
      { header: 'Value', key: 'value', width: 12 }, { header: 'Quality', key: 'quality', width: 10 }, { header: 'Source', key: 'source', width: 10 },
    ], rows);
    const buffer = Buffer.from(await wb.xlsx.writeBuffer());
    return reply
      .header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('content-disposition', `attachment; filename="report_${r.query.metric}_${stamp}.xlsx"`)
      .send(buffer);
  });
}

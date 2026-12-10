import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { exec, q, q1, tx } from '../db.js';
import { audit, requireAuth } from '../auth.js';
import { conflictOn, idParam, parse, text, timezone, uuid } from '../http.js';
import { badRequest, hashPassword, HttpError, notFound, passwordProblems } from '../util.js';
import { CHANNELS } from '../services/notify.js';

const emailSchema = z.string().trim().toLowerCase().max(254).regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Invalid e-mail address');
const role = z.enum(['admin', 'manager', 'operator', 'viewer']);
const channels = z.array(z.enum(CHANNELS as [string, ...string[]])).min(1).max(5);

export async function adminRoutes(app: FastifyInstance) {
  // ───────── Users ─────────
  app.get('/users', { preHandler: requireAuth('users.manage') }, async (req) => ({
    users: await q(
      `SELECT u.id, u.email::text AS email, u.full_name, u.role_key AS role, u.locale, u.is_active, u.last_login_at, u.created_at,
              ARRAY(SELECT farm_id FROM user_farm_access a WHERE a.user_id = u.id)::text[] AS farm_ids
         FROM users u WHERE u.org_id = $1 ORDER BY u.full_name`, [req.user!.orgId]),
  }));

  async function setFarms(db: any, orgId: string, userId: string, farmIds: string[]) {
    const valid = await q<{ id: string }>('SELECT id FROM farms WHERE org_id = $1 AND id = ANY($2::uuid[])', [orgId, farmIds], db);
    if (valid.length !== new Set(farmIds).size) throw badRequest('invalid_farm', 'One of the selected farms does not exist');
    await exec('DELETE FROM user_farm_access WHERE user_id = $1', [userId], db);
    for (const f of valid) await exec('INSERT INTO user_farm_access (user_id, farm_id) VALUES ($1, $2)', [userId, f.id], db);
  }

  app.post('/users', { preHandler: requireAuth('users.manage') }, async (req, reply) => {
    const body = parse(z.object({
      email: emailSchema, fullName: text(120), role, password: z.string(), locale: z.enum(['en', 'fr', 'ar']).default('en'),
      farmIds: z.array(uuid).max(200).default([]),
    }), req.body);
    const problem = passwordProblems(body.password);
    if (problem) throw badRequest('weak_password', problem);
    const hash = await hashPassword(body.password);
    const id = await tx(async (db) => {
      const row = await q1<{ id: string }>(
        `INSERT INTO users (org_id, email, full_name, password_hash, role_key, locale) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [req.user!.orgId, body.email, body.fullName, hash, body.role, body.locale], db).catch((e) => conflictOn(e, 'This e-mail address is already in use'));
      await setFarms(db, req.user!.orgId, row!.id, body.farmIds);
      return row!.id;
    });
    await audit({ req }, 'user.created', 'user', id, { email: body.email, role: body.role });
    return reply.code(201).send({ id });
  });

  app.patch('/users/:id', { preHandler: requireAuth('users.manage') }, async (req) => {
    const id = idParam(req);
    const body = parse(z.object({
      fullName: text(120).optional(), role: role.optional(), isActive: z.boolean().optional(), farmIds: z.array(uuid).max(200).optional(),
      password: z.string().optional(),
    }), req.body);
    const target = await q1('SELECT id, role_key, is_active FROM users WHERE id = $1 AND org_id = $2', [id, req.user!.orgId]);
    if (!target) throw notFound('User');
    if (id === req.user!.id && (body.role !== undefined && body.role !== target.role_key || body.isActive === false)) {
      throw badRequest('self_change', 'You cannot change your own role or deactivate your own account');
    }
    const losesAdmin = target.role_key === 'admin' && target.is_active && ((body.role && body.role !== 'admin') || body.isActive === false);
    if (losesAdmin) {
      const others = await q1<{ c: number }>(`SELECT count(*)::int AS c FROM users WHERE org_id = $1 AND role_key = 'admin' AND is_active AND id <> $2`, [req.user!.orgId, id]);
      if ((others?.c ?? 0) === 0) throw badRequest('last_admin', 'The organisation must keep at least one active administrator');
    }
    let hash: string | null = null;
    if (body.password !== undefined) {
      const problem = passwordProblems(body.password);
      if (problem) throw badRequest('weak_password', problem);
      hash = await hashPassword(body.password);
    }
    await tx(async (db) => {
      await exec(
        `UPDATE users SET full_name = COALESCE($2, full_name), role_key = COALESCE($3, role_key), is_active = COALESCE($4, is_active),
                password_hash = COALESCE($5, password_hash), updated_at = now() WHERE id = $1`,
        [id, body.fullName ?? null, body.role ?? null, body.isActive ?? null, hash], db);
      if (body.farmIds) await setFarms(db, req.user!.orgId, id, body.farmIds);
      // Deactivation, a role change or an admin password reset signs the user out everywhere.
      if (body.isActive === false || hash || (body.role && body.role !== target.role_key)) {
        await exec('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [id], db);
      }
    });
    await audit({ req }, 'user.updated', 'user', id, { ...body, password: body.password ? '[changed]' : undefined });
    return { ok: true };
  });

  // ───────── Organisation, roles, settings ─────────
  app.get('/organization', { preHandler: requireAuth() }, async (req) => ({
    organization: await q1('SELECT id, name, slug, timezone, created_at FROM organizations WHERE id = $1', [req.user!.orgId]),
  }));

  app.patch('/organization', { preHandler: requireAuth('org.manage') }, async (req) => {
    const body = parse(z.object({ name: text(120, 2).optional(), timezone: timezone.optional() }), req.body);
    await exec('UPDATE organizations SET name = COALESCE($2, name), timezone = COALESCE($3, timezone) WHERE id = $1',
      [req.user!.orgId, body.name ?? null, body.timezone ?? null]);
    await audit({ req }, 'organization.updated', 'organization', req.user!.orgId, body);
    return { ok: true };
  });

  app.get('/roles', { preHandler: requireAuth() }, async () => ({
    roles: await q(
      `SELECT r.key, r.name, r.rank, COALESCE(array_agg(rp.permission_key ORDER BY rp.permission_key) FILTER (WHERE rp.permission_key IS NOT NULL), '{}')::text[] AS permissions
         FROM roles r LEFT JOIN role_permissions rp ON rp.role_key = r.key GROUP BY r.key ORDER BY r.rank DESC`),
    permissions: await q('SELECT key, description FROM permissions ORDER BY key'),
  }));

  const ORG_SETTINGS: Record<string, z.ZodTypeAny> = {
    'alerts.default_reminder_minutes': z.number().int().min(0).max(10080),
    'alerts.default_escalate_minutes': z.number().int().min(0).max(10080),
    'dashboard.stale_after_minutes': z.number().int().min(1).max(1440),
  };
  app.get('/settings', { preHandler: requireAuth() }, async (req) => {
    const rows = await q(`SELECT org_id, key, value, updated_at FROM system_settings WHERE org_id IS NULL OR org_id = $1 ORDER BY key`, [req.user!.orgId]);
    return {
      platform: Object.fromEntries(rows.filter((r) => !r.org_id).map((r) => [r.key, r.value])),
      organization: {
        'alerts.default_reminder_minutes': 30, 'alerts.default_escalate_minutes': 60, 'dashboard.stale_after_minutes': 15,
        ...Object.fromEntries(rows.filter((r) => r.org_id).map((r) => [r.key, r.value])),
      },
    };
  });
  app.put('/settings/:key', { preHandler: requireAuth('org.manage') }, async (req) => {
    const { key } = parse(z.object({ key: z.string().max(80) }), req.params);
    const schema = ORG_SETTINGS[key];
    if (!schema) throw notFound('Setting');
    const { value } = parse(z.object({ value: schema }), req.body);
    await exec(
      `INSERT INTO system_settings (org_id, key, value, updated_by) VALUES ($1,$2,$3,$4)
       ON CONFLICT (COALESCE(org_id, '00000000-0000-0000-0000-000000000000'::uuid), key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [req.user!.orgId, key, JSON.stringify(value), req.user!.id]);
    await audit({ req }, 'settings.updated', 'setting', key, { value });
    return { ok: true };
  });

  // ───────── Device-health alert rules ─────────
  app.get('/alert-rules', { preHandler: requireAuth('farms.read') }, async (req) => ({
    rules: await q('SELECT kind, enabled, severity, params, reminder_minutes, escalate_after_minutes, notify_channels, updated_at FROM alert_rules WHERE org_id = $1 ORDER BY kind', [req.user!.orgId]),
  }));
  app.put('/alert-rules/:kind', { preHandler: requireAuth('thresholds.manage') }, async (req) => {
    const { kind } = parse(z.object({ kind: z.enum(['device_offline', 'low_battery', 'missing_data', 'invalid_data']) }), req.params);
    const body = parse(z.object({
      enabled: z.boolean(), severity: z.enum(['warning', 'critical']),
      params: z.record(z.string(), z.number().min(0).max(100000)),
      reminderMinutes: z.number().int().min(0).max(10080), escalateAfterMinutes: z.number().int().min(0).max(10080), notifyChannels: channels,
    }), req.body);
    const n = await exec(
      `UPDATE alert_rules SET enabled = $3, severity = $4, params = $5, reminder_minutes = $6, escalate_after_minutes = $7, notify_channels = $8, updated_at = now()
        WHERE org_id = $1 AND kind = $2`,
      [req.user!.orgId, kind, body.enabled, body.severity, JSON.stringify(body.params), body.reminderMinutes, body.escalateAfterMinutes, body.notifyChannels]);
    if (n === 0) throw new HttpError(404, 'not_found', 'Rule not found');
    await audit({ req }, 'alert_rule.updated', 'alert_rule', kind, body);
    return { ok: true };
  });

  // ───────── Audit log ─────────
  app.get('/audit-logs', { preHandler: requireAuth('audit.read') }, async (req) => {
    const query = parse(z.object({
      limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0),
      action: z.string().max(60).optional(), userId: uuid.optional(),
    }), req.query);
    const params = [req.user!.orgId, query.action ? `${query.action}%` : null, query.userId ?? null];
    const where = `l.org_id = $1 AND ($2::text IS NULL OR l.action LIKE $2) AND ($3::uuid IS NULL OR l.user_id = $3)`;
    const total = await q1<{ c: number }>(`SELECT count(*)::int AS c FROM audit_logs l WHERE ${where}`, params);
    const rows = await q(
      `SELECT l.id, l.occurred_at, l.action, l.entity_type, l.entity_id, l.actor, l.ip, l.details, u.full_name AS user_name
         FROM audit_logs l LEFT JOIN users u ON u.id = l.user_id WHERE ${where}
        ORDER BY l.occurred_at DESC, l.id DESC LIMIT $4 OFFSET $5`, [...params, query.limit, query.offset]);
    return { total: total?.c ?? 0, logs: rows };
  });

  // ───────── Notification delivery log (organisation-wide) ─────────
  app.get('/notifications/deliveries', { preHandler: requireAuth('notifications.admin') }, async (req) => {
    const query = parse(z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) }), req.query);
    // Message bodies are deliberately not returned: they can contain password-reset links.
    const rows = await q(
      `SELECT n.id, n.created_at, n.channel, n.kind, n.severity, n.title, n.status, n.is_simulated, n.attempts, n.last_error, n.sent_at,
              n.alert_id, u.full_name AS user_name
         FROM notifications n LEFT JOIN users u ON u.id = n.user_id
        WHERE n.org_id = $1 AND n.kind <> 'password_reset'
        ORDER BY n.created_at DESC LIMIT $2 OFFSET $3`, [req.user!.orgId, query.limit, query.offset]);
    return { deliveries: rows };
  });
}

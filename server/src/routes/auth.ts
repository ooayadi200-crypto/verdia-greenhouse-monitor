import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../config.js';
import { exec, q, q1, tx } from '../db.js';
import { audit, clearSessionCookie, createSession, ensureOrgDefaults, requireAuth, SESSION_COOKIE, setSessionCookie } from '../auth.js';
import { parse, idParam, text, optText, timezone } from '../http.js';
import { badRequest, hashPassword, HttpError, passwordProblems, randomToken, sha256, slugify, verifyPassword } from '../util.js';
import { channelStatus, createNotification } from '../services/notify.js';
import { word } from '../i18n.js';

const email = z.string().trim().toLowerCase().max(254).regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Invalid e-mail address');
const MAX_FAILED_LOGINS = 8;
let dummyHash: Promise<string> | null = null;

function checkPassword(password: string) {
  const problem = passwordProblems(password);
  if (problem) throw badRequest('weak_password', problem);
}

export async function authRoutes(app: FastifyInstance) {
  const strict = { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } };

  app.post('/auth/register', strict, async (req, reply) => {
    if (!config.allowSignup) throw new HttpError(403, 'signup_disabled', 'Self-service sign-up is disabled');
    const body = parse(z.object({
      organizationName: text(120, 2), fullName: text(120), email, password: z.string(), locale: z.enum(['en', 'fr', 'ar']).default('en'),
      timezone: timezone.default('UTC'),
    }), req.body);
    checkPassword(body.password);
    if (await q1('SELECT 1 FROM users WHERE email = $1', [body.email])) throw new HttpError(409, 'conflict', 'This e-mail address is already registered');
    const passwordHash = await hashPassword(body.password);
    const created = await tx(async (db) => {
      const org = await q1<{ id: string }>(
        'INSERT INTO organizations (name, slug, timezone) VALUES ($1, $2, $3) RETURNING id',
        [body.organizationName, `${slugify(body.organizationName)}-${randomToken(4).toLowerCase().replace(/[^a-z0-9]/g, 'x')}`, body.timezone], db);
      const user = await q1<{ id: string }>(
        `INSERT INTO users (org_id, email, full_name, password_hash, role_key, locale) VALUES ($1,$2,$3,$4,'admin',$5) RETURNING id`,
        [org!.id, body.email, body.fullName, passwordHash, body.locale], db);
      await ensureOrgDefaults(org!.id, db);
      return { orgId: org!.id, userId: user!.id };
    });
    await audit({ req, orgId: created.orgId, userId: created.userId, actor: body.email }, 'organization.created', 'organization', created.orgId);
    setSessionCookie(reply, await createSession(created.userId, req));
    return reply.code(201).send({ ok: true });
  });

  app.post('/auth/login', strict, async (req, reply) => {
    const body = parse(z.object({ email, password: z.string().min(1).max(200) }), req.body);
    const invalid = new HttpError(401, 'invalid_credentials', 'Incorrect e-mail or password');
    const user = await q1('SELECT * FROM users WHERE email = $1', [body.email]);
    if (!user) {
      // Spend the same time as a real check so response timing does not reveal which e-mails exist.
      dummyHash ??= hashPassword(randomToken(16));
      await verifyPassword(body.password, await dummyHash);
      await audit({ req, actor: body.email }, 'auth.login_failed', 'user', null, { reason: 'unknown_email' });
      throw invalid;
    }
    if (user.locked_until && new Date(user.locked_until) > new Date()) {
      await audit({ req, orgId: user.org_id, userId: user.id, actor: body.email }, 'auth.login_blocked', 'user', user.id, { reason: 'locked' });
      throw new HttpError(429, 'account_locked', 'Too many failed attempts. Try again in a few minutes.');
    }
    if (!(await verifyPassword(body.password, user.password_hash))) {
      const failed = user.failed_login_count + 1;
      const lock = failed >= MAX_FAILED_LOGINS;
      await exec(`UPDATE users SET failed_login_count = $2, locked_until = CASE WHEN $3 THEN now() + interval '15 minutes' ELSE locked_until END WHERE id = $1`,
        [user.id, lock ? 0 : failed, lock]);
      await audit({ req, orgId: user.org_id, userId: user.id, actor: body.email }, lock ? 'auth.account_locked' : 'auth.login_failed', 'user', user.id);
      throw invalid;
    }
    if (!user.is_active) throw new HttpError(403, 'account_disabled', 'This account has been deactivated');
    await exec('UPDATE users SET failed_login_count = 0, locked_until = NULL, last_login_at = now() WHERE id = $1', [user.id]);
    setSessionCookie(reply, await createSession(user.id, req));
    await audit({ req, orgId: user.org_id, userId: user.id, actor: body.email }, 'auth.login', 'user', user.id);
    return { ok: true };
  });

  app.post('/auth/logout', async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    if (token) {
      const s = await q1<{ user_id: string }>('UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL RETURNING user_id', [sha256(token)]);
      if (s) await audit({ req, userId: s.user_id }, 'auth.logout', 'user', s.user_id);
    }
    clearSessionCookie(reply);
    return { ok: true };
  });

  app.get('/auth/me', { preHandler: requireAuth() }, async (req) => {
    const u = req.user!;
    const row = await q1('SELECT phone, telegram_chat_id, last_login_at FROM users WHERE id = $1', [u.id]);
    const org = await q1('SELECT id, name, timezone FROM organizations WHERE id = $1', [u.orgId]);
    return {
      user: { id: u.id, email: u.email, fullName: u.fullName, role: u.role, locale: u.locale, phone: row.phone, telegramChatId: row.telegram_chat_id },
      organization: org,
      permissions: [...u.permissions],
      farmIds: u.farmIds,
      channels: channelStatus(),
      vapidPublicKey: config.vapid.publicKey ?? null,
      appName: config.appName,
      liveStream: config.liveStream,
    };
  });

  app.patch('/auth/me', { preHandler: requireAuth() }, async (req) => {
    const body = parse(z.object({
      fullName: text(120).optional(), locale: z.enum(['en', 'fr', 'ar']).optional(),
      phone: optText(24).refine((v) => !v || /^\+?[0-9 ()-]{6,24}$/.test(v), 'Invalid phone number').optional(),
      telegramChatId: optText(32).refine((v) => !v || /^-?[0-9]{3,20}$/.test(v), 'Telegram chat id must be numeric').optional(),
    }), req.body);
    await exec(
      `UPDATE users SET full_name = COALESCE($2, full_name), locale = COALESCE($3, locale),
              phone = CASE WHEN $4 THEN $5 ELSE phone END, telegram_chat_id = CASE WHEN $6 THEN $7 ELSE telegram_chat_id END, updated_at = now()
        WHERE id = $1`,
      [req.user!.id, body.fullName ?? null, body.locale ?? null, body.phone !== undefined, body.phone ?? null,
       body.telegramChatId !== undefined, body.telegramChatId ?? null]);
    return { ok: true };
  });

  app.post('/auth/password/change', { preHandler: requireAuth(), ...strict }, async (req) => {
    const body = parse(z.object({ currentPassword: z.string().max(200), newPassword: z.string() }), req.body);
    const u = await q1('SELECT password_hash FROM users WHERE id = $1', [req.user!.id]);
    if (!(await verifyPassword(body.currentPassword, u.password_hash))) throw badRequest('invalid_credentials', 'Current password is incorrect');
    checkPassword(body.newPassword);
    await exec('UPDATE users SET password_hash = $2, password_changed_at = now() WHERE id = $1', [req.user!.id, await hashPassword(body.newPassword)]);
    // Every other session is signed out: a stolen cookie stops working once the password changes.
    await exec('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL', [req.user!.id, req.user!.sessionId]);
    await audit({ req }, 'auth.password_changed', 'user', req.user!.id);
    return { ok: true };
  });

  // Always answers the same way, whether or not the address exists.
  app.post('/auth/password/forgot', strict, async (req) => {
    const body = parse(z.object({ email }), req.body);
    const user = await q1('SELECT id, org_id, locale, is_active FROM users WHERE email = $1', [body.email]);
    if (user?.is_active) {
      const token = randomToken(32);
      await exec(`INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '60 minutes')`, [user.id, sha256(token)]);
      const link = `${config.appUrl}/reset-password?token=${token}`;
      await createNotification({
        orgId: user.org_id, userId: user.id, channel: 'email', kind: 'password_reset', destination: body.email,
        title: word('reset_title', user.locale, { app: config.appName }), body: word('reset_body', user.locale, { link }),
      });
      if (!config.isProd && channelStatus().email.mode === 'simulated') {
        req.log.warn({ resetLink: link }, 'DEV ONLY - SMTP is not configured, password reset link logged instead of e-mailed');
      }
      await audit({ req, orgId: user.org_id, userId: user.id, actor: body.email }, 'auth.password_reset_requested', 'user', user.id);
    }
    return { ok: true };
  });

  app.post('/auth/password/reset', strict, async (req) => {
    const body = parse(z.object({ token: z.string().min(20).max(100), password: z.string() }), req.body);
    checkPassword(body.password);
    const hash = await hashPassword(body.password);
    const userId = await tx(async (db) => {
      const t = await q1<{ id: string; user_id: string }>(
        `UPDATE password_reset_tokens SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING id, user_id`,
        [sha256(body.token)], db);
      if (!t) throw badRequest('invalid_token', 'This reset link is invalid or has expired');
      await exec('UPDATE users SET password_hash = $2, password_changed_at = now(), failed_login_count = 0, locked_until = NULL WHERE id = $1', [t.user_id, hash], db);
      await exec('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [t.user_id], db);
      await exec('UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [t.user_id], db);
      return t.user_id;
    });
    await audit({ req, userId }, 'auth.password_reset', 'user', userId);
    return { ok: true };
  });

  app.get('/auth/sessions', { preHandler: requireAuth() }, async (req) => {
    const rows = await q(
      `SELECT id, created_at, last_seen_at, expires_at, ip, user_agent FROM sessions
        WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now() ORDER BY last_seen_at DESC`, [req.user!.id]);
    return { sessions: rows.map((s) => ({ ...s, current: s.id === req.user!.sessionId })) };
  });

  app.delete('/auth/sessions/:id', { preHandler: requireAuth() }, async (req) => {
    const id = idParam(req);
    await exec('UPDATE sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL', [id, req.user!.id]);
    await audit({ req }, 'auth.session_revoked', 'session', id);
    return { ok: true };
  });
}

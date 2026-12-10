import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.js';
import { exec, q, q1, type Db, pool } from './db.js';
import { forbidden, HttpError, notFound, randomToken, sha256 } from './util.js';

export const SESSION_COOKIE = 'vsid';

export interface AuthUser {
  id: string;
  orgId: string;
  orgName: string;
  email: string;
  fullName: string;
  role: string;
  rank: number;
  locale: string;
  permissions: Set<string>;
  sessionId: string;
  /** null = every farm of the organisation (administrators); otherwise the assigned farms only. */
  farmIds: string[] | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthUser;
  }
}

// Role → permissions is table-driven (roles / role_permissions) and cached in memory.
let roleCache: Map<string, { rank: number; perms: Set<string> }> | null = null;
export async function loadRoles(force = false) {
  if (roleCache && !force) return roleCache;
  const rows = await q<{ key: string; rank: number; perms: string[] }>(
    `SELECT r.key, r.rank, COALESCE(array_agg(rp.permission_key) FILTER (WHERE rp.permission_key IS NOT NULL), '{}')::text[] AS perms
       FROM roles r LEFT JOIN role_permissions rp ON rp.role_key = r.key GROUP BY r.key, r.rank`,
  );
  roleCache = new Map(rows.map((r) => [r.key, { rank: r.rank, perms: new Set(r.perms) }]));
  return roleCache;
}

export async function createSession(userId: string, req: FastifyRequest): Promise<string> {
  const token = randomToken(32);
  await exec(
    `INSERT INTO sessions (user_id, token_hash, expires_at, ip, user_agent)
     VALUES ($1, $2, now() + make_interval(hours => $3), $4, $5)`,
    [userId, sha256(token), config.sessionTtlHours, req.ip, String(req.headers['user-agent'] ?? '').slice(0, 300)],
  );
  return token;
}

export function setSessionCookie(reply: FastifyReply, token: string) {
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: 'lax',
    path: '/',
    maxAge: config.sessionTtlHours * 3600,
  });
}
export const clearSessionCookie = (reply: FastifyReply) => reply.clearCookie(SESSION_COOKIE, { path: '/' });

async function resolveSession(token: string): Promise<AuthUser | null> {
  const row = await q1(
    `SELECT s.id AS session_id, s.last_seen_at, u.id, u.org_id, o.name AS org_name, u.email::text AS email, u.full_name,
            u.role_key, u.locale,
            ARRAY(SELECT a.farm_id FROM user_farm_access a WHERE a.user_id = u.id)::text[] AS farm_ids
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       JOIN organizations o ON o.id = u.org_id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()
        AND u.is_active AND o.archived_at IS NULL`,
    [sha256(token)],
  );
  if (!row) return null;
  const roles = await loadRoles();
  const role = roles.get(row.role_key);
  if (!role) return null;
  if (Date.now() - new Date(row.last_seen_at).getTime() > 60_000) {
    exec('UPDATE sessions SET last_seen_at = now() WHERE id = $1', [row.session_id]).catch(() => undefined);
  }
  return {
    id: row.id,
    orgId: row.org_id,
    orgName: row.org_name,
    email: row.email,
    fullName: row.full_name,
    role: row.role_key,
    rank: role.rank,
    locale: row.locale,
    permissions: role.perms,
    sessionId: row.session_id,
    farmIds: row.role_key === 'admin' ? null : row.farm_ids,
  };
}

/**
 * Route guard. Authenticates the session cookie, blocks cross-site state changes and, when a
 * permission is given, enforces it. All authorisation happens here on the server.
 */
export function requireAuth(permission?: string) {
  return async (req: FastifyRequest) => {
    const token = req.cookies[SESSION_COOKIE];
    const user = token ? await resolveSession(token) : null;
    if (!user) throw new HttpError(401, 'unauthenticated', 'Please sign in');
    // CSRF defence in depth: browsers cannot add a custom header cross-origin without CORS
    // approval (which this API never grants), on top of the SameSite=Lax cookie.
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.headers['x-requested-with'] !== 'verdia') {
      throw new HttpError(403, 'csrf', 'Missing X-Requested-With header');
    }
    if (permission && !user.permissions.has(permission)) throw forbidden();
    req.user = user;
  };
}

export const can = (user: AuthUser, permission: string) => user.permissions.has(permission);

/** Returns the farm when it belongs to the user's organisation AND the user may access it. */
export async function getFarm(user: AuthUser, farmId: string, db: Db = pool) {
  const farm = await q1(
    `SELECT * FROM farms WHERE id = $1 AND org_id = $2 AND ($3::uuid[] IS NULL OR id = ANY($3::uuid[]))`,
    [farmId, user.orgId, user.farmIds],
    db,
  );
  if (!farm) throw notFound('Farm');
  return farm;
}

export async function getGreenhouse(user: AuthUser, greenhouseId: string, db: Db = pool) {
  const gh = await q1(
    `SELECT g.*, f.name AS farm_name, f.timezone AS farm_timezone
       FROM greenhouses g JOIN farms f ON f.id = g.farm_id
      WHERE g.id = $1 AND g.org_id = $2 AND ($3::uuid[] IS NULL OR g.farm_id = ANY($3::uuid[]))`,
    [greenhouseId, user.orgId, user.farmIds],
    db,
  );
  if (!gh) throw notFound('Greenhouse');
  return gh;
}

/** Devices not yet assigned to a greenhouse are visible to people allowed to manage devices. */
export async function getDevice(user: AuthUser, deviceId: string, db: Db = pool) {
  const device = await q1(
    `SELECT d.*, g.farm_id FROM devices d LEFT JOIN greenhouses g ON g.id = d.greenhouse_id
      WHERE d.id = $1 AND d.org_id = $2
        AND ($3::uuid[] IS NULL OR g.farm_id = ANY($3::uuid[]) OR (d.greenhouse_id IS NULL AND $4::boolean))`,
    [deviceId, user.orgId, user.farmIds, can(user, 'devices.manage')],
    db,
  );
  if (!device) throw notFound('Device');
  return device;
}

export async function audit(
  ctx: { req?: FastifyRequest; orgId?: string | null; userId?: string | null; actor?: string | null },
  action: string,
  entityType?: string | null,
  entityId?: string | null,
  details: Record<string, unknown> = {},
) {
  const user = ctx.req?.user;
  try {
    await exec(
      `INSERT INTO audit_logs (org_id, user_id, actor, action, entity_type, entity_id, ip, user_agent, details)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        ctx.orgId ?? user?.orgId ?? null,
        ctx.userId ?? user?.id ?? null,
        ctx.actor ?? user?.email ?? null,
        action,
        entityType ?? null,
        entityId ?? null,
        ctx.req?.ip ?? null,
        ctx.req ? String(ctx.req.headers['user-agent'] ?? '').slice(0, 300) : null,
        JSON.stringify(details),
      ],
    );
  } catch (err) {
    console.error('[audit] failed to write audit log', (err as Error).message);
  }
}

const farmCache = new Map<string, { farmId: string | null; at: number }>();
/** greenhouse → farm lookup for tagging live events (cached for a minute). */
export async function farmOfGreenhouse(greenhouseId: string | null | undefined): Promise<string | null> {
  if (!greenhouseId) return null;
  const hit = farmCache.get(greenhouseId);
  if (hit && Date.now() - hit.at < 60_000) return hit.farmId;
  const row = await q1<{ farm_id: string }>('SELECT farm_id FROM greenhouses WHERE id = $1', [greenhouseId]);
  farmCache.set(greenhouseId, { farmId: row?.farm_id ?? null, at: Date.now() });
  return row?.farm_id ?? null;
}

/** Creates the per-organisation defaults (device-health alert rules). Idempotent. */
export async function ensureOrgDefaults(orgId: string, db: Db = pool) {
  await exec(
    `INSERT INTO alert_rules (org_id, kind, severity, params, reminder_minutes, escalate_after_minutes) VALUES
       ($1, 'device_offline', 'critical', '{"missed_intervals":3,"min_seconds":120}', 60, 120),
       ($1, 'low_battery',    'warning',  '{"warn_pct":20,"crit_pct":10,"hysteresis":5}', 0, 0),
       ($1, 'missing_data',   'warning',  '{"missed_intervals":5,"min_seconds":300}', 0, 0),
       ($1, 'invalid_data',   'warning',  '{"count":3,"window_minutes":10}', 0, 0)
     ON CONFLICT (org_id, kind) DO NOTHING`,
    [orgId],
    db,
  );
}

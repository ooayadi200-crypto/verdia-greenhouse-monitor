import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { exec, q, q1 } from '../db.js';
import { audit, getFarm, getGreenhouse, requireAuth } from '../auth.js';
import { conflictOn, idParam, optText, parse, text, timezone, uuid } from '../http.js';
import { badRequest, notFound } from '../util.js';
import { listGreenhouses } from '../services/reports.js';
import { metricTypes } from '../services/ingest.js';
import { activeThreshold } from '../services/alerts.js';
import { pool } from '../db.js';

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM');
const dim = z.number().positive().max(100000).nullish();

export async function assetRoutes(app: FastifyInstance) {
  app.get('/metric-types', { preHandler: requireAuth() }, async () => ({
    metricTypes: [...(await metricTypes()).values()].sort((a: any, b: any) => a.sort_order - b.sort_order),
  }));

  // ───────── Crops ─────────
  app.get('/crops', { preHandler: requireAuth('farms.read') }, async (req) => ({
    crops: await q('SELECT id, name, growth_stages, org_id IS NULL AS builtin FROM crops WHERE org_id IS NULL OR org_id = $1 ORDER BY name', [req.user!.orgId]),
  }));
  app.post('/crops', { preHandler: requireAuth('greenhouses.manage') }, async (req, reply) => {
    const body = parse(z.object({ name: text(80), growthStages: z.array(text(40)).min(1).max(12).optional() }), req.body);
    const row = await q1<{ id: string }>(
      `INSERT INTO crops (org_id, name, growth_stages) VALUES ($1, $2, COALESCE($3, ARRAY['seedling','vegetative','flowering','fruiting'])) RETURNING id`,
      [req.user!.orgId, body.name, body.growthStages ?? null]).catch((e) => conflictOn(e, 'A crop with this name already exists'));
    await audit({ req }, 'crop.created', 'crop', row!.id, body);
    return reply.code(201).send({ id: row!.id });
  });

  // ───────── Farms ─────────
  app.get('/farms', { preHandler: requireAuth('farms.read') }, async (req) => {
    const { includeArchived } = parse(z.object({ includeArchived: z.coerce.boolean().default(false) }), req.query);
    return {
      farms: await q(
        `SELECT f.*, (SELECT count(*)::int FROM greenhouses g WHERE g.farm_id = f.id AND g.archived_at IS NULL) AS greenhouse_count,
                (SELECT count(*)::int FROM user_farm_access a WHERE a.farm_id = f.id) AS assigned_users
           FROM farms f
          WHERE f.org_id = $1 AND ($2::uuid[] IS NULL OR f.id = ANY($2::uuid[])) AND ($3::boolean OR f.archived_at IS NULL)
          ORDER BY f.name`, [req.user!.orgId, req.user!.farmIds, includeArchived]),
    };
  });

  const farmBody = z.object({
    name: text(120), location: optText(200), latitude: z.number().min(-90).max(90).nullish(), longitude: z.number().min(-180).max(180).nullish(),
    timezone: timezone.default('UTC'), notes: optText(2000),
  });
  app.post('/farms', { preHandler: requireAuth('farms.manage') }, async (req, reply) => {
    const b = parse(farmBody, req.body);
    const row = await q1<{ id: string }>(
      `INSERT INTO farms (org_id, name, location, latitude, longitude, timezone, notes) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [req.user!.orgId, b.name, b.location, b.latitude ?? null, b.longitude ?? null, b.timezone, b.notes]);
    // A manager who creates a farm is assigned to it, otherwise they could not see what they just created.
    if (req.user!.farmIds !== null) await exec('INSERT INTO user_farm_access (user_id, farm_id) VALUES ($1, $2)', [req.user!.id, row!.id]);
    await audit({ req }, 'farm.created', 'farm', row!.id, { name: b.name });
    return reply.code(201).send({ id: row!.id });
  });
  app.patch('/farms/:id', { preHandler: requireAuth('farms.manage') }, async (req) => {
    const id = idParam(req);
    await getFarm(req.user!, id);
    const b = parse(farmBody.partial(), req.body);
    await exec(
      `UPDATE farms SET name = COALESCE($2, name), location = CASE WHEN $3 THEN $4 ELSE location END,
              latitude = CASE WHEN $5 THEN $6 ELSE latitude END, longitude = CASE WHEN $7 THEN $8 ELSE longitude END,
              timezone = COALESCE($9, timezone), notes = CASE WHEN $10 THEN $11 ELSE notes END, updated_at = now() WHERE id = $1`,
      [id, b.name ?? null, b.location !== undefined, b.location ?? null, b.latitude !== undefined, b.latitude ?? null,
       b.longitude !== undefined, b.longitude ?? null, (req.body as any)?.timezone ? b.timezone : null, b.notes !== undefined, b.notes ?? null]);
    await audit({ req }, 'farm.updated', 'farm', id, b);
    return { ok: true };
  });
  for (const action of ['archive', 'restore'] as const) {
    app.post(`/farms/:id/${action}`, { preHandler: requireAuth('farms.manage') }, async (req) => {
      const id = idParam(req);
      await getFarm(req.user!, id);
      await exec(`UPDATE farms SET archived_at = ${action === 'archive' ? 'now()' : 'NULL'}, updated_at = now() WHERE id = $1`, [id]);
      await audit({ req }, `farm.${action}d`, 'farm', id);
      return { ok: true };
    });
  }

  // ───────── Greenhouses ─────────
  app.get('/greenhouses', { preHandler: requireAuth('farms.read') }, async (req) => {
    const query = parse(z.object({ farmId: uuid.optional(), includeArchived: z.coerce.boolean().default(false) }), req.query);
    return { greenhouses: await listGreenhouses(req.user!, query) };
  });

  app.get('/greenhouses/:id', { preHandler: requireAuth('farms.read') }, async (req) => {
    const id = idParam(req);
    const [greenhouse] = await listGreenhouses(req.user!, { id, includeArchived: true });
    if (!greenhouse) throw notFound('Greenhouse');
    const now = new Date();
    // Attach the limits currently in force to each reading so the UI can draw them.
    const readings = [];
    for (const r of greenhouse.readings) {
      const t = await activeThreshold(pool, id, r.metric, now);
      readings.push({ ...r, limits: t ? { warnMin: t.warn_min, warnMax: t.warn_max, critMin: t.crit_min, critMax: t.crit_max } : null });
    }
    const devices = await q(
      `SELECT id, device_uid, name, model, status, is_online, last_seen_at, last_battery_pct, last_rssi_dbm, report_interval_s
         FROM devices WHERE greenhouse_id = $1 AND archived_at IS NULL ORDER BY name`, [id]);
    const alerts = await q(
      `SELECT a.id, a.kind, a.metric_key, a.severity, a.status, a.opened_at, a.last_value, a.limit_value, d.name AS device_name
         FROM alerts a LEFT JOIN devices d ON d.id = a.device_id
        WHERE a.greenhouse_id = $1 AND a.status <> 'resolved' ORDER BY (a.severity = 'critical') DESC, a.opened_at DESC`, [id]);
    return { greenhouse: { ...greenhouse, readings }, devices, alerts };
  });

  const ghBody = z.object({
    farmId: uuid, name: text(120), location: optText(200), lengthM: dim, widthM: dim, heightM: dim,
    cropId: uuid.nullish(), growthStage: optText(40), dayStart: time.default('06:00'), dayEnd: time.default('20:00'), notes: optText(2000),
  });
  async function checkCrop(orgId: string, cropId: string | null | undefined) {
    if (cropId && !(await q1('SELECT 1 FROM crops WHERE id = $1 AND (org_id IS NULL OR org_id = $2)', [cropId, orgId]))) {
      throw badRequest('invalid_crop', 'Unknown crop');
    }
  }
  app.post('/greenhouses', { preHandler: requireAuth('greenhouses.manage') }, async (req, reply) => {
    const b = parse(ghBody, req.body);
    const farm = await getFarm(req.user!, b.farmId);
    if (farm.archived_at) throw badRequest('farm_archived', 'This farm is archived');
    await checkCrop(req.user!.orgId, b.cropId);
    const row = await q1<{ id: string }>(
      `INSERT INTO greenhouses (org_id, farm_id, name, location, length_m, width_m, height_m, crop_id, growth_stage, day_start, day_end, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [req.user!.orgId, b.farmId, b.name, b.location, b.lengthM ?? null, b.widthM ?? null, b.heightM ?? null, b.cropId ?? null,
       b.growthStage, b.dayStart, b.dayEnd, b.notes]);
    await audit({ req }, 'greenhouse.created', 'greenhouse', row!.id, { name: b.name, farmId: b.farmId });
    return reply.code(201).send({ id: row!.id });
  });
  app.patch('/greenhouses/:id', { preHandler: requireAuth('greenhouses.manage') }, async (req) => {
    const id = idParam(req);
    await getGreenhouse(req.user!, id);
    const raw = (req.body ?? {}) as Record<string, unknown>;
    const b = parse(ghBody.partial(), raw);
    if (b.farmId) await getFarm(req.user!, b.farmId);
    await checkCrop(req.user!.orgId, b.cropId);
    const has = (k: string) => Object.prototype.hasOwnProperty.call(raw, k);
    await exec(
      `UPDATE greenhouses SET
         farm_id = COALESCE($2, farm_id), name = COALESCE($3, name),
         location = CASE WHEN $4 THEN $5 ELSE location END,
         length_m = CASE WHEN $6 THEN $7 ELSE length_m END, width_m = CASE WHEN $8 THEN $9 ELSE width_m END,
         height_m = CASE WHEN $10 THEN $11 ELSE height_m END, crop_id = CASE WHEN $12 THEN $13 ELSE crop_id END,
         growth_stage = CASE WHEN $14 THEN $15 ELSE growth_stage END,
         day_start = COALESCE($16::time, day_start), day_end = COALESCE($17::time, day_end),
         notes = CASE WHEN $18 THEN $19 ELSE notes END, updated_at = now()
       WHERE id = $1`,
      [id, b.farmId ?? null, b.name ?? null, has('location'), b.location ?? null, has('lengthM'), b.lengthM ?? null, has('widthM'), b.widthM ?? null,
       has('heightM'), b.heightM ?? null, has('cropId'), b.cropId ?? null, has('growthStage'), b.growthStage ?? null,
       has('dayStart') ? b.dayStart : null, has('dayEnd') ? b.dayEnd : null, has('notes'), b.notes ?? null]);
    await audit({ req }, 'greenhouse.updated', 'greenhouse', id, b);
    return { ok: true };
  });
  for (const action of ['archive', 'restore'] as const) {
    app.post(`/greenhouses/:id/${action}`, { preHandler: requireAuth('greenhouses.manage') }, async (req) => {
      const id = idParam(req);
      await getGreenhouse(req.user!, id);
      await exec(`UPDATE greenhouses SET archived_at = ${action === 'archive' ? 'now()' : 'NULL'}, updated_at = now() WHERE id = $1`, [id]);
      if (action === 'archive') {
        // An archived greenhouse must not keep paging people.
        await exec(`UPDATE alerts SET status = 'resolved', resolved_at = now(), resolution = 'manual', resolved_by = $2, resolution_note = 'Greenhouse archived'
                     WHERE greenhouse_id = $1 AND status <> 'resolved'`, [id, req.user!.id]);
      }
      await audit({ req }, `greenhouse.${action}d`, 'greenhouse', id);
      return { ok: true };
    });
  }
}

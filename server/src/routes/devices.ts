import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { exec, q, q1, tx } from '../db.js';
import { audit, getDevice, getGreenhouse, requireAuth, can } from '../auth.js';
import { conflictOn, idParam, optText, parse, text, uuid } from '../http.js';
import { HttpError, notFound, randomToken, sha256 } from '../util.js';
import { authenticateDevice, heartbeat, ingest, metricTypes } from '../services/ingest.js';

const newKey = () => `vd_${randomToken(27)}`;

async function deviceFromRequest(req: FastifyRequest) {
  let uid = req.headers['x-device-id'];
  let key = req.headers['x-device-key'];
  const authz = req.headers.authorization;
  if ((!uid || !key) && authz?.startsWith('Bearer ')) {
    const [u, ...rest] = authz.slice(7).split(':');
    uid = u;
    key = rest.join(':');
  }
  const device = await authenticateDevice(String(uid ?? ''), String(key ?? ''));
  if (!device) throw new HttpError(401, 'device_unauthorized', 'Unknown device or wrong key');
  return device;
}

export async function deviceRoutes(app: FastifyInstance) {
  // ───────── Sensor ingestion (device credentials, no user session) ─────────
  const ingestOpts = {
    bodyLimit: 64 * 1024,
    config: { rateLimit: { max: 240, timeWindow: '1 minute', keyGenerator: (req: FastifyRequest) => `dev:${req.headers['x-device-id'] ?? req.ip}` } },
  };
  app.post('/ingest', ingestOpts, async (req, reply) => {
    const device = await deviceFromRequest(req);
    if (!req.body || typeof req.body !== 'object') throw new HttpError(400, 'invalid_payload', 'Expected a JSON object');
    const result = await ingest(device, req.body as any, 'rest', req.ip);
    return reply.code(result.rejected.length && !result.accepted && !result.duplicates ? 422 : 202).send(result);
  });
  app.post('/ingest/heartbeat', ingestOpts, async (req, reply) => {
    const device = await deviceFromRequest(req);
    await heartbeat(device, 'rest', req.ip);
    return reply.code(202).send({ ok: true, serverTime: new Date().toISOString(), reportIntervalS: device.report_interval_s });
  });

  // ───────── Device management ─────────
  app.get('/devices', { preHandler: requireAuth('farms.read') }, async (req) => {
    const query = parse(z.object({ greenhouseId: uuid.optional(), includeArchived: z.coerce.boolean().default(false) }), req.query);
    const u = req.user!;
    return {
      devices: await q(
        `SELECT d.id, d.device_uid, d.name, d.model, d.firmware_version, d.status, d.report_interval_s, d.is_online, d.last_seen_at,
                d.last_battery_pct, d.last_rssi_dbm, d.last_transport, d.secret_hint, d.greenhouse_id, d.archived_at, d.created_at,
                g.name AS greenhouse_name, f.name AS farm_name,
                (SELECT count(*)::int FROM sensors s WHERE s.device_id = d.id AND s.is_active) AS sensor_count
           FROM devices d LEFT JOIN greenhouses g ON g.id = d.greenhouse_id LEFT JOIN farms f ON f.id = g.farm_id
          WHERE d.org_id = $1
            AND ($2::uuid[] IS NULL OR g.farm_id = ANY($2::uuid[]) OR (d.greenhouse_id IS NULL AND $3::boolean))
            AND ($4::uuid IS NULL OR d.greenhouse_id = $4) AND ($5::boolean OR d.archived_at IS NULL)
          ORDER BY f.name NULLS FIRST, g.name, d.name`,
        [u.orgId, u.farmIds, can(u, 'devices.manage'), query.greenhouseId ?? null, query.includeArchived]),
    };
  });

  app.get('/devices/:id', { preHandler: requireAuth('farms.read') }, async (req) => {
    const id = idParam(req);
    const d = await getDevice(req.user!, id);
    const { secret_hash: _secret, ...device } = d;
    const sensors = await q(
      `SELECT s.id, s.name, s.metric_key, s.is_active, s.calibration_offset, s.calibration_scale, s.calibrated_at, s.calibration_notes,
              s.last_value, s.last_recorded_at, s.last_quality, m.unit, m.decimals
         FROM sensors s JOIN metric_types m ON m.key = s.metric_key WHERE s.device_id = $1 ORDER BY m.sort_order`, [id]);
    const connections = await q('SELECT event, transport, reason, occurred_at FROM device_connection_events WHERE device_id = $1 ORDER BY occurred_at DESC LIMIT 50', [id]);
    const rejected = await q('SELECT metric_key, raw_value, reason, recorded_at, received_at FROM rejected_measurements WHERE device_id = $1 ORDER BY received_at DESC LIMIT 30', [id]);
    return { device, sensors, connections, rejected };
  });

  const deviceBody = z.object({
    name: text(120),
    deviceUid: z.string().regex(/^[A-Za-z0-9_-]{4,64}$/, 'Use 4-64 letters, digits, - or _').optional(),
    greenhouseId: uuid.nullish(), model: optText(80), reportIntervalS: z.number().int().min(5).max(86400).default(60),
    metrics: z.array(z.string().max(40)).max(20).default([]),
  });
  app.post('/devices', { preHandler: requireAuth('devices.manage') }, async (req, reply) => {
    const b = parse(deviceBody, req.body);
    if (b.greenhouseId) await getGreenhouse(req.user!, b.greenhouseId);
    const types = await metricTypes();
    const metrics = b.metrics.filter((m) => types.has(m) && !types.get(m)!.is_derived);
    const key = newKey();
    const uid = b.deviceUid ?? `gh-${randomToken(6).toLowerCase().replace(/[^a-z0-9]/g, '0')}`;
    const id = await tx(async (db) => {
      const row = await q1<{ id: string }>(
        `INSERT INTO devices (org_id, greenhouse_id, device_uid, name, model, secret_hash, secret_hint, report_interval_s)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [req.user!.orgId, b.greenhouseId ?? null, uid, b.name, b.model, sha256(key), key.slice(-4), b.reportIntervalS], db)
        .catch((e) => conflictOn(e, 'This device ID is already registered'));
      for (const m of metrics) {
        await exec('INSERT INTO sensors (org_id, device_id, greenhouse_id, metric_key, name) VALUES ($1,$2,$3,$4,$5)',
          [req.user!.orgId, row!.id, b.greenhouseId ?? null, m, `${b.name} · ${types.get(m)!.name}`], db);
      }
      return row!.id;
    });
    await audit({ req }, 'device.registered', 'device', id, { deviceUid: uid, greenhouseId: b.greenhouseId ?? null });
    // The key is returned exactly once; only its hash is stored.
    return reply.code(201).send({ id, deviceUid: uid, deviceKey: key });
  });

  app.patch('/devices/:id', { preHandler: requireAuth('devices.manage') }, async (req) => {
    const id = idParam(req);
    const device = await getDevice(req.user!, id);
    const raw = (req.body ?? {}) as Record<string, unknown>;
    const b = parse(z.object({
      name: text(120).optional(), greenhouseId: uuid.nullish(), model: optText(80).optional(),
      reportIntervalS: z.number().int().min(5).max(86400).optional(), status: z.enum(['active', 'disabled']).optional(),
    }), raw);
    const moving = Object.prototype.hasOwnProperty.call(raw, 'greenhouseId') && (b.greenhouseId ?? null) !== device.greenhouse_id;
    if (moving && b.greenhouseId) await getGreenhouse(req.user!, b.greenhouseId);
    await tx(async (db) => {
      await exec(
        `UPDATE devices SET name = COALESCE($2, name), greenhouse_id = CASE WHEN $3 THEN $4 ELSE greenhouse_id END,
                model = CASE WHEN $5 THEN $6 ELSE model END, report_interval_s = COALESCE($7, report_interval_s),
                status = COALESCE($8, status), updated_at = now() WHERE id = $1`,
        [id, b.name ?? null, moving, b.greenhouseId ?? null, b.model !== undefined, b.model ?? null, b.reportIntervalS ?? null, b.status ?? null], db);
      if (moving) {
        // Sensors follow their device. Past measurements keep the greenhouse they were taken in.
        await exec('UPDATE sensors SET greenhouse_id = $2 WHERE device_id = $1', [id, b.greenhouseId ?? null], db);
        await exec(`UPDATE sensor_alert_state SET level = 'normal', pending_level = NULL, pending_since = NULL WHERE sensor_id IN (SELECT id FROM sensors WHERE device_id = $1)`, [id], db);
        await exec(`UPDATE alerts SET status = 'resolved', resolved_at = now(), resolution = 'manual', resolved_by = $2, resolution_note = 'Device moved'
                     WHERE device_id = $1 AND status <> 'resolved'`, [id, req.user!.id], db);
      }
    });
    await audit({ req }, 'device.updated', 'device', id, b);
    return { ok: true };
  });

  app.post('/devices/:id/rotate-key', { preHandler: requireAuth('devices.manage') }, async (req) => {
    const id = idParam(req);
    const device = await getDevice(req.user!, id);
    const key = newKey();
    await exec('UPDATE devices SET secret_hash = $2, secret_hint = $3, updated_at = now() WHERE id = $1', [id, sha256(key), key.slice(-4)]);
    await exec(`INSERT INTO device_connection_events (org_id, device_id, event, reason) VALUES ($1,$2,'key_rotated','rotated by user')`, [device.org_id, id]);
    await audit({ req }, 'device.key_rotated', 'device', id);
    return { deviceUid: device.device_uid, deviceKey: key };
  });

  app.post('/devices/:id/archive', { preHandler: requireAuth('devices.manage') }, async (req) => {
    const id = idParam(req);
    await getDevice(req.user!, id);
    await exec(`UPDATE devices SET archived_at = now(), status = 'disabled', is_online = false WHERE id = $1`, [id]);
    await exec('UPDATE sensors SET is_active = false WHERE device_id = $1', [id]);
    await exec(`UPDATE alerts SET status = 'resolved', resolved_at = now(), resolution = 'manual', resolved_by = $2, resolution_note = 'Device archived'
                 WHERE device_id = $1 AND status <> 'resolved'`, [id, req.user!.id]);
    await audit({ req }, 'device.archived', 'device', id);
    return { ok: true };
  });

  app.patch('/sensors/:id', { preHandler: requireAuth('devices.manage') }, async (req) => {
    const id = idParam(req);
    const sensor = await q1(
      `SELECT s.id, s.device_id FROM sensors s LEFT JOIN greenhouses g ON g.id = s.greenhouse_id
        WHERE s.id = $1 AND s.org_id = $2 AND ($3::uuid[] IS NULL OR g.farm_id = ANY($3::uuid[]) OR s.greenhouse_id IS NULL)`,
      [id, req.user!.orgId, req.user!.farmIds]);
    if (!sensor) throw notFound('Sensor');
    const b = parse(z.object({
      name: text(120).optional(), isActive: z.boolean().optional(),
      calibrationOffset: z.number().min(-10000).max(10000).optional(), calibrationScale: z.number().min(0.001).max(1000).optional(),
      calibrationNotes: optText(500).optional(),
    }), req.body);
    const calibrated = b.calibrationOffset !== undefined || b.calibrationScale !== undefined;
    await exec(
      `UPDATE sensors SET name = COALESCE($2, name), is_active = COALESCE($3, is_active),
              calibration_offset = COALESCE($4, calibration_offset), calibration_scale = COALESCE($5, calibration_scale),
              calibration_notes = CASE WHEN $6 THEN $7 ELSE calibration_notes END,
              calibrated_at = CASE WHEN $8 THEN now() ELSE calibrated_at END WHERE id = $1`,
      [id, b.name ?? null, b.isActive ?? null, b.calibrationOffset ?? null, b.calibrationScale ?? null,
       b.calibrationNotes !== undefined, b.calibrationNotes ?? null, calibrated]);
    await audit({ req }, calibrated ? 'sensor.calibrated' : 'sensor.updated', 'sensor', id, b);
    return { ok: true };
  });
}

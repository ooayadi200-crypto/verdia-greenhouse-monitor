import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { isConnectionError, q1 } from './db.js';
import { HttpError } from './util.js';
import { authRoutes } from './routes/auth.js';
import { adminRoutes } from './routes/admin.js';
import { assetRoutes } from './routes/assets.js';
import { deviceRoutes } from './routes/devices.js';
import { monitoringRoutes } from './routes/monitoring.js';
import { maybeTick, runMaintenance, tickOnce, workerState } from './services/worker.js';
import { dispatchPending } from './services/notify.js';
import { safeEqualHex, sha256 } from './util.js';
import { mqttState } from './services/mqtt.js';

export async function buildApp(opts: { rateLimit?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: config.logLevel,
      // Structured JSON logs; credentials never reach the log stream.
      redact: ['req.headers.cookie', 'req.headers.authorization', 'req.headers["x-device-key"]'],
    },
    trustProxy: config.trustProxy,
    bodyLimit: 256 * 1024,
  });

  await app.register(cookie);
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],   // charts set inline style attributes
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        workerSrc: ["'self'"],
        manifestSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        upgradeInsecureRequests: config.isProd ? [] : null,
      },
    },
    hsts: config.isProd ? { maxAge: 15552000, includeSubDomains: true } : false,
    crossOriginEmbedderPolicy: false,
  });
  if (opts.rateLimit ?? !config.isTest) {
    await app.register(rateLimit, { global: true, max: 600, timeWindow: '1 minute' });
  }

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof HttpError) {
      return reply.code(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    const status = typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500 && isConnectionError(err)) {
      req.log.error({ err: err.message }, 'database unavailable');
      return reply.code(503).header('retry-after', '10')
        .send({ error: { code: 'service_unavailable', message: 'The service is temporarily unavailable. Please try again in a moment.' } });
    }
    if (status === 500) {
      req.log.error({ err }, 'unhandled error');
      return reply.code(500).send({ error: { code: 'internal_error', message: 'Something went wrong on our side. Please try again.' } });
    }
    const code = status === 429 ? 'rate_limited' : status === 413 ? 'payload_too_large' : 'bad_request';
    return reply.code(status).send({ error: { code, message: status === 429 ? 'Too many requests. Please slow down.' : err.message } });
  });

  // Liveness: the process is up. Readiness: its dependencies are usable.
  app.get('/healthz', async () => ({ status: 'ok', uptimeSeconds: Math.round(process.uptime()) }));
  app.get('/readyz', async (_req, reply) => {
    const checks: Record<string, unknown> = {};
    let ok = true;
    try {
      await q1('SELECT 1');
      checks.database = 'ok';
    } catch (err) {
      ok = false;
      checks.database = `error: ${(err as Error).message}`;
    }
    if (config.worker.enabled) {
      const age = workerState.lastTickAt ? Date.now() - workerState.lastTickAt.getTime() : null;
      const stale = age !== null && age > config.worker.intervalMs * 6;
      checks.worker = { lastTickAt: workerState.lastTickAt, lastError: workerState.lastError, stale };
      if (stale) ok = false;
    }
    if (config.mqtt.enabled) checks.mqtt = mqttState;
    return reply.code(ok ? 200 : 503).send({ status: ok ? 'ready' : 'degraded', checks });
  });

  if (config.serverless) {
    // No background worker here: run the checks when the dashboard is viewed or a sensor reports.
    app.addHook('onRequest', async (req) => {
      if (req.url.startsWith('/api/v1/dashboard') || req.url.startsWith('/api/v1/ingest')) await maybeTick();
    });
  }
  // Scheduled job entry point (Vercel Cron or any external scheduler). Disabled unless CRON_SECRET is set.
  app.get('/api/v1/cron/tick', async (req, reply) => {
    const given = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (!config.cronSecret || !safeEqualHex(sha256(given), sha256(config.cronSecret))) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'Not found' } });
    }
    const effects = await tickOnce();
    const dispatched = await dispatchPending(100);
    await runMaintenance();
    return { ok: true, alertEffects: effects, dispatched };
  });

  await app.register(async (api) => {
    await authRoutes(api);
    await adminRoutes(api);
    await assetRoutes(api);
    await deviceRoutes(api);
    await monitoringRoutes(api);
  }, { prefix: '/api/v1' });

  // Production: the API process also serves the built web app (single container deployment).
  const here = path.dirname(fileURLToPath(import.meta.url));
  const webDist = config.webDist ?? path.resolve(here, '../../web/dist');
  const hasWeb = existsSync(path.join(webDist, 'index.html'));
  if (hasWeb) {
    await app.register(fastifyStatic, {
      root: webDist,
      setHeaders(res, file) {
        // The app shell and service worker must always be revalidated; hashed assets can be cached forever.
        if (/(index\.html|sw\.js|manifest\.webmanifest)$/.test(file)) res.header('cache-control', 'no-cache');
        else if (file.includes(`${path.sep}assets${path.sep}`)) res.header('cache-control', 'public, max-age=31536000, immutable');
      },
    });
  }
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/') || !hasWeb || req.method !== 'GET') {
      return reply.code(404).send({ error: { code: 'not_found', message: 'Not found' } });
    }
    return reply.header('cache-control', 'no-cache').sendFile('index.html');
  });

  return app;
}

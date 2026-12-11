// Entry point for serverless hosts (Vercel): the same Fastify app, invoked per request.
// See DEPLOYMENT.md "Vercel (demo mode)" for what does NOT work in this mode.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { loadRoles } from './auth.js';

let ready: Promise<FastifyInstance> | null = null;

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  try {
    ready ??= (async () => {
      await loadRoles();
      const app = await buildApp();
      await app.ready();
      return app;
    })();
    const app = await ready;
    app.server.emit('request', req, res);
  } catch (err) {
    ready = null; // let the next request retry the initialisation
    console.error('[vercel] initialisation failed:', (err as Error).message);
    res.statusCode = 503;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: { code: 'service_unavailable', message: 'The service is starting or its database is unavailable.' } }));
  }
}

// Runs the Vercel function locally (one handler call per request, serverless mode) for testing:
//   npm run build:vercel && node --env-file=.env scripts/vercel-local.mjs   -> http://localhost:4200
process.env.SERVERLESS = '1';
process.env.NODE_ENV = 'production';
process.env.COOKIE_SECURE = 'false';       // plain HTTP on localhost
process.env.CRON_SECRET ??= 'local-cron-secret';
const { default: handler } = await import('../api/index.mjs');
const { createServer } = await import('node:http');
const port = Number(process.env.VERCEL_LOCAL_PORT ?? 4200);
createServer((req, res) => handler(req, res)).listen(port, () => console.log(`Vercel function emulation on http://localhost:${port}`));

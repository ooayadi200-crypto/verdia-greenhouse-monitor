// Vercel function: every /api/* request is handled by the bundled Fastify app.
// The bundle is produced by `npm run build:vercel` (server/dist/vercel.mjs).
export { default } from '../server/dist/vercel.mjs';

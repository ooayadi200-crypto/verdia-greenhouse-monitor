import { config } from './config.js';
import { migrate, pool, waitForDatabase } from './db.js';
import { buildApp } from './app.js';
import { loadRoles } from './auth.js';
import { startWorker } from './services/worker.js';
import { startMqtt } from './services/mqtt.js';

// A lost database connection must never take the process down: requests fail with an error,
// the pool reconnects, and the background worker simply retries on its next tick.
process.on('unhandledRejection', (reason) => console.error('[process] unhandled rejection:', reason));

async function main() {
  await waitForDatabase((m) => console.log(`[startup] ${m}`));
  if (process.env.AUTO_MIGRATE !== 'false') {
    const applied = await migrate((m) => console.log(`[migrate] ${m}`));
    if (applied.length === 0) console.log('[migrate] database schema is up to date');
  }
  await loadRoles();
  const app = await buildApp();
  await app.listen({ host: config.host, port: config.port });

  const stopWorker = config.worker.enabled ? startWorker(app.log) : () => undefined;
  let stopMqtt: () => Promise<void> = async () => undefined;
  if (config.mqtt.enabled) {
    try {
      stopMqtt = await startMqtt(app.log);
    } catch (err) {
      app.log.error({ err }, 'MQTT broker failed to start; REST ingestion is still available');
    }
  }

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    app.log.info({ signal }, 'shutting down');
    stopWorker();
    await stopMqtt().catch(() => undefined);
    await app.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[fatal]', err);
  process.exit(1);
});

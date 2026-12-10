import net from 'node:net';
import tls from 'node:tls';
import { readFileSync } from 'node:fs';
import { Aedes } from 'aedes';
import { config } from '../config.js';
import { q1 } from '../db.js';
import { authenticateDevice, heartbeat, ingest, type DeviceRow } from './ingest.js';

/**
 * Embedded MQTT broker (Aedes). Devices authenticate with their own device id + key, and may
 * only publish to their own topics:
 *   gh/<device_uid>/telemetry   JSON telemetry (same body as the REST endpoint)
 *   gh/<device_uid>/status      heartbeat
 * Devices cannot subscribe to anything except gh/<device_uid>/cmd, so one compromised device
 * cannot read another farm's data. TLS is enabled when a certificate and key are configured.
 */
export const mqttState = { running: false, tcpPort: null as number | null, tlsPort: null as number | null, clients: 0 };

type Log = { info: (o: any, m?: string) => void; warn: (o: any, m?: string) => void; error: (o: any, m?: string) => void };
const MAX_PAYLOAD = 16 * 1024;

export async function startMqtt(log: Log): Promise<() => Promise<void>> {
  const broker = await Aedes.createBroker();
  const devices = new Map<string, DeviceRow>();              // client id → authenticated device
  const buckets = new Map<string, { tokens: number; at: number }>(); // simple per-client rate limit

  broker.authenticate = (client, username, password, done) => {
    authenticateDevice(username ?? undefined, password ? Buffer.from(password).toString('utf8') : undefined)
      .then((device) => {
        if (!device) {
          const err = new Error('Bad device id or key') as Error & { returnCode: number };
          err.returnCode = 4;
          return done(err as any, false);
        }
        devices.set(client.id, device);
        done(null, true);
      })
      .catch((err) => done(err, false));
  };

  broker.authorizePublish = (client, packet, done) => {
    const device = client ? devices.get(client.id) : undefined;
    if (!device) return done(new Error('not authenticated'));
    const allowed = [`gh/${device.device_uid}/telemetry`, `gh/${device.device_uid}/status`];
    if (!allowed.includes(packet.topic)) return done(new Error('topic not allowed for this device'));
    if (packet.payload.length > MAX_PAYLOAD) return done(new Error('payload too large'));
    done(null);
  };

  broker.authorizeSubscribe = (client, sub, done) => {
    const device = client ? devices.get(client.id) : undefined;
    done(null, device && sub.topic === `gh/${device.device_uid}/cmd` ? sub : null);
  };

  broker.on('client', (client) => {
    mqttState.clients = broker.connectedClients;
    const device = devices.get(client.id);
    if (device) heartbeat(device, 'mqtt').catch((err) => log.error({ err }, 'mqtt heartbeat failed'));
  });
  broker.on('clientDisconnect', (client) => {
    devices.delete(client.id);
    buckets.delete(client.id);
    mqttState.clients = broker.connectedClients;
  });

  broker.on('publish', (packet, client) => {
    if (!client) return; // broker-internal messages
    const known = devices.get(client.id);
    if (!known) return;
    // Token bucket: 30 messages burst, refilled at 2 per second.
    const now = Date.now();
    const b = buckets.get(client.id) ?? { tokens: 30, at: now };
    b.tokens = Math.min(30, b.tokens + ((now - b.at) / 1000) * 2);
    b.at = now;
    buckets.set(client.id, b);
    if (b.tokens < 1) return log.warn({ device: known.device_uid }, 'mqtt rate limit: message dropped');
    b.tokens -= 1;

    (async () => {
      // Re-read the device so key rotation, disabling and re-assignment take effect immediately.
      const device = await q1<DeviceRow>(`SELECT * FROM devices WHERE id = $1 AND status = 'active' AND archived_at IS NULL`, [known.id]);
      if (!device || device.secret_hash !== known.secret_hash) return client.close();
      if (packet.topic.endsWith('/status')) return heartbeat(device, 'mqtt');
      let payload: unknown;
      try {
        payload = JSON.parse(packet.payload.toString('utf8'));
      } catch {
        return log.warn({ device: device.device_uid }, 'mqtt: payload is not valid JSON');
      }
      if (!payload || typeof payload !== 'object') return;
      await ingest(device, payload as any, 'mqtt');
    })().catch((err) => log.error({ err }, 'mqtt ingest failed'));
  });

  const servers: net.Server[] = [];
  const listen = (server: net.Server, port: number) =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, config.host, () => resolve());
    });

  if (config.mqtt.tcpEnabled) {
    const tcp = net.createServer(broker.handle);
    await listen(tcp, config.mqtt.port);
    servers.push(tcp);
    mqttState.tcpPort = (tcp.address() as net.AddressInfo).port;
    log.info({ port: mqttState.tcpPort }, 'MQTT broker listening (plain TCP - development only)');
  }
  if (config.mqtt.tlsCertFile && config.mqtt.tlsKeyFile) {
    const secure = tls.createServer(
      { cert: readFileSync(config.mqtt.tlsCertFile), key: readFileSync(config.mqtt.tlsKeyFile), minVersion: 'TLSv1.2' },
      broker.handle,
    );
    await listen(secure, config.mqtt.tlsPort);
    servers.push(secure);
    mqttState.tlsPort = config.mqtt.tlsPort;
    log.info({ port: config.mqtt.tlsPort }, 'MQTT broker listening (TLS)');
  } else if (config.isProd) {
    log.warn({}, 'MQTT TLS is not configured (MQTT_TLS_CERT_FILE / MQTT_TLS_KEY_FILE)');
  }
  mqttState.running = servers.length > 0;

  return async () => {
    mqttState.running = false;
    await new Promise<void>((resolve) => broker.close(() => resolve()));
    await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  };
}

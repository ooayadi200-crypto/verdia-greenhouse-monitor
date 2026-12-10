/**
 * Sensor simulator.
 *   npm run simulate -- [--transport mqtt|rest] [--interval 10] [--scenario <name>] [--device <uid>]
 *                       [--duration 600] [--chaos] [--url http://localhost:4100] [--mqtt-url mqtt://localhost:18830]
 * Device ids and keys are read from .simulator.json (written by `npm run seed`), or from
 * SIM_DEVICE_ID / SIM_DEVICE_KEY for a single device registered by hand.
 * --chaos additionally re-sends duplicates and delayed (old-timestamp) messages to exercise the
 * platform's duplicate / out-of-order protections.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import mqtt from 'mqtt';
import { buildPayload, newState, SCENARIOS, type Scenario, type SimDevice } from '../services/simulator.js';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string, def?: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};

const transport = opt('transport', 'mqtt') as 'mqtt' | 'rest';
const interval = Number(opt('interval', '10'));
const duration = Number(opt('duration', '0'));
const baseUrl = opt('url', process.env.SIM_URL ?? `http://localhost:${process.env.PORT ?? 4100}`)!;
const mqttUrl = opt('mqtt-url', process.env.SIM_MQTT_URL ?? `mqtt://localhost:${process.env.MQTT_PORT ?? 18830}`)!;
const forced = opt('scenario');
const only = opt('device');
const chaos = flag('chaos');
const utcOffset = Number(opt('utc-offset', '1'));

if (forced && !SCENARIOS.includes(forced as Scenario)) {
  console.error(`Unknown scenario "${forced}". Available: ${SCENARIOS.join(', ')}`);
  process.exit(1);
}

function loadDevices(): SimDevice[] {
  if (process.env.SIM_DEVICE_ID && process.env.SIM_DEVICE_KEY) {
    return [{
      uid: process.env.SIM_DEVICE_ID, key: process.env.SIM_DEVICE_KEY, name: process.env.SIM_DEVICE_ID, greenhouse: '-', intervalS: interval,
      metrics: (process.env.SIM_METRICS ?? 'air_temperature,humidity,soil_moisture,battery,rssi').split(','), scenario: 'normal',
    }];
  }
  const file = opt('file', process.env.SIM_FILE ?? path.resolve(process.cwd(), '..', '.simulator.json'))!;
  if (!existsSync(file)) {
    console.error(`No simulator profile found at ${file}. Run "npm run seed" first, or set SIM_DEVICE_ID and SIM_DEVICE_KEY.`);
    process.exit(1);
  }
  return JSON.parse(readFileSync(file, 'utf8')).devices;
}

const devices = loadDevices().filter((d) => !only || d.uid === only).map((d) => ({ ...d, scenario: (forced as Scenario) ?? d.scenario }));
console.log(`Simulating ${devices.length} device(s) over ${transport.toUpperCase()} every ${interval}s${chaos ? ' (chaos mode)' : ''}`);
for (const d of devices) console.log(`  ${d.uid.padEnd(26)} ${d.scenario.padEnd(12)} ${d.greenhouse}`);

interface Runner { send: (payload: unknown) => Promise<void>; close: () => void }

function restRunner(d: SimDevice): Runner {
  return {
    async send(payload) {
      const res = await fetch(`${baseUrl}/api/v1/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-device-id': d.uid, 'x-device-key': d.key },
        body: JSON.stringify(payload),
      });
      if (res.status >= 400 && res.status !== 422) console.warn(`  [${d.uid}] HTTP ${res.status} ${await res.text()}`);
    },
    close() {},
  };
}
function mqttRunner(d: SimDevice): Runner {
  const client = mqtt.connect(mqttUrl, { clientId: `sim-${d.uid}`, username: d.uid, password: d.key, reconnectPeriod: 3000, clean: true });
  client.on('error', (err) => console.warn(`  [${d.uid}] MQTT error: ${err.message}`));
  return {
    send: (payload) => new Promise((resolve) => {
      if (!client.connected) return resolve();
      client.publish(`gh/${d.uid}/telemetry`, JSON.stringify(payload), { qos: 1 }, () => resolve());
    }),
    close: () => client.end(true),
  };
}

const runners = devices.map((d, i) => {
  const state = newState(i * 7 + 3, d.scenario);
  const runner = transport === 'rest' ? restRunner(d) : mqttRunner(d);
  let last: unknown = null;
  let sent = 0;
  const tick = async () => {
    // "offline" devices report for a little while, then fall silent.
    if (d.scenario === 'offline' && sent >= 3) return;
    const now = new Date();
    const payload = buildPayload(d, state, now, utcOffset);
    try {
      await runner.send(payload);
      sent++;
      if (chaos && last && Math.random() < 0.15) await runner.send(last);                       // duplicate
      if (chaos && Math.random() < 0.1) {                                                       // delayed message, ~40 minutes old
        await runner.send(buildPayload(d, { ...state }, new Date(now.getTime() - 40 * 60_000 - Math.random() * 60_000), utcOffset));
      }
      last = payload;
    } catch (err) {
      console.warn(`  [${d.uid}] send failed: ${(err as Error).message}`);
    }
  };
  const timer = setInterval(tick, interval * 1000);
  setTimeout(tick, 500 + i * 150);
  return { timer, runner };
});

const stop = () => {
  for (const r of runners) { clearInterval(r.timer); r.runner.close(); }
  console.log('Simulator stopped.');
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
if (duration > 0) setTimeout(stop, duration * 1000);

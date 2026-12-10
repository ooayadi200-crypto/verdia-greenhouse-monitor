/**
 * Sensor simulator model. Produces plausible greenhouse measurements with a day/night cycle,
 * plus named abnormal scenarios used to exercise the alert engine.
 * These curves are for demonstration only - they are not agronomic reference data.
 */
export type Scenario = 'normal' | 'heat' | 'cold' | 'dry' | 'humid' | 'low_battery' | 'faulty' | 'offline' | 'weak_signal';
export const SCENARIOS: Scenario[] = ['normal', 'heat', 'cold', 'dry', 'humid', 'low_battery', 'faulty', 'offline', 'weak_signal'];

export interface SimDevice {
  uid: string;
  key: string;
  name: string;
  greenhouse: string;
  metrics: string[];
  intervalS: number;
  scenario: Scenario;
}
export interface SimState { battery: number; samples: number; seed: number }

export const newState = (seed: number, scenario: Scenario): SimState => ({
  battery: scenario === 'low_battery' ? 13 : 70 + (seed % 28), samples: 0, seed,
});

// Small deterministic noise so that seeded history is reproducible.
function noise(seed: number, t: number, amplitude: number): number {
  const x = Math.sin(seed * 12.9898 + t * 0.00007853) * 43758.5453;
  return (x - Math.floor(x) - 0.5) * 2 * amplitude;
}
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Value of one metric at an instant. `utcOffsetH` shifts the solar day to the farm's local time. */
export function sample(metric: string, at: Date, scenario: Scenario, state: SimState, utcOffsetH = 1): number {
  const t = at.getTime() / 1000;
  const hour = (((at.getUTCHours() + at.getUTCMinutes() / 60 + utcOffsetH) % 24) + 24) % 24;
  const sun = Math.max(0, Math.sin(((hour - 6) / 13) * Math.PI));           // 0 at night, 1 around 12:30
  const warm = Math.sin(((hour - 9) / 24) * 2 * Math.PI);                   // peaks mid-afternoon
  const s = state.seed;
  let temp = 21.5 + 4.5 * warm + (s % 5) * 0.3 + noise(s, t, 0.35);
  if (scenario === 'heat') temp += 13.5;
  if (scenario === 'cold') temp -= 15;
  let rh = 70 - 2.4 * (temp - 21.5) + noise(s + 1, t, 1.8);
  if (scenario === 'humid') rh += 24;
  if (scenario === 'heat') rh -= 8;
  rh = clamp(rh, 18, 99);
  switch (metric) {
    case 'air_temperature': return round(temp, 2);
    case 'humidity': return round(rh, 1);
    case 'soil_temperature': return round(19.5 + 2.2 * Math.sin(((hour - 12) / 24) * 2 * Math.PI) + (scenario === 'heat' ? 5 : 0) + noise(s + 2, t, 0.15), 2);
    case 'soil_moisture': {
      if (scenario === 'dry') return round(clamp(19 + noise(s + 3, t, 1.2), 5, 100), 1);
      const cycle = (t % 21600) / 21600;                                    // irrigation every 6 h
      return round(clamp(66 - 18 * cycle + noise(s + 3, t, 0.8), 0, 100), 1);
    }
    case 'co2': return Math.round(clamp(620 - 230 * sun + noise(s + 4, t, 18), 300, 2500));
    case 'light': return Math.round(Math.max(0, 52000 * sun * (0.85 + noise(s + 5, t / 40, 0.15))));
    case 'par': return Math.round(Math.max(0, 960 * sun * (0.85 + noise(s + 5, t / 40, 0.15))));
    case 'ec': return round(clamp(2.2 + noise(s + 6, t, 0.08), 0, 20), 2);
    case 'ph': return round(clamp(6.0 + noise(s + 7, t, 0.07), 0, 14), 2);
    case 'water_level': return round(clamp(88 - 55 * ((t % 86400) / 86400) + noise(s + 8, t, 0.5), 0, 100), 1);
    case 'pressure': return round(1013 + 4 * Math.sin(t / 40000 + s) + noise(s + 9, t, 0.3), 1);
    case 'battery': return round(clamp(state.battery, 0, 100), 1);
    case 'rssi': return Math.round((scenario === 'weak_signal' ? -96 : -63) + noise(s + 10, t, 4));
    default: return 0;
  }
}
const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;

/** Builds the telemetry payload a device would send now. Faulty devices emit broken-sensor values. */
export function buildPayload(device: SimDevice, state: SimState, at: Date, utcOffsetH = 1) {
  state.samples++;
  state.battery -= device.scenario === 'low_battery' ? 0.04 : 0.0015;
  const readings = device.metrics.map((metric) => {
    let value: number | string = sample(metric, at, device.scenario, state, utcOffsetH);
    if (device.scenario === 'faulty' && metric !== 'battery' && metric !== 'rssi' && state.samples % 2 === 0) {
      // Typical failure signatures: disconnected probe (-127 °C), saturated ADC, garbage text.
      value = metric === 'ph' ? 25.5 : metric === 'air_temperature' ? -127 : state.samples % 4 === 0 ? 'ERR' : 9999;
    }
    return { metric, value };
  });
  return { ts: at.toISOString(), readings };
}

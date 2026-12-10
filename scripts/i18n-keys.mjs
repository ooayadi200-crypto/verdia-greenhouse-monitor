// Lists every user-facing source string in the web app, and reports any that lack a French or
// Arabic translation.   Usage: node scripts/i18n-keys.mjs [--missing]
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve('web/src');
const files = [];
(function walk(dir) {
  for (const f of readdirSync(dir)) {
    const p = path.join(dir, f);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.tsx?$/.test(f) && !f.startsWith('locales')) files.push(p);
  }
})(root);

const keys = new Set();
const BS = String.fromCharCode(92);
const unescape = (s) => s.split(BS + "'").join("'").split(BS + '"').join('"');
const SQ = new RegExp("\\bt\\(\\s*'((?:[^'\\\\]|\\\\.)+)'", 'g');
const DQ = new RegExp('\\bt\\(\\s*"((?:[^"\\\\]|\\\\.)+)"', 'g');
const MAPS = /const (?:STATUS|LEVEL_LABEL|CHANNEL_LABEL|EVENT_LABEL|REASON_LABEL|KIND|DELIVERY|ACTIVITY|ROLE_LABEL|RULES)\b[^=]*=\s*\{([\s\S]*?)\n\};/g;
const VALUE = new RegExp("(?::|label:|title:|help:)\\s*'((?:[^'\\\\]|\\\\.)+)'", 'g');

for (const file of files) {
  const src = readFileSync(file, 'utf8');
  for (const m of src.matchAll(SQ)) keys.add(unescape(m[1]));
  for (const m of src.matchAll(DQ)) keys.add(unescape(m[1]));
  // Label maps whose values are translated at render time.
  for (const block of src.matchAll(MAPS)) {
    for (const m of block[1].matchAll(VALUE)) if (!/^(good|warn|crit|plain|count|hysteresis|[a-z]+_[a-z_]+)$/.test(m[1])) keys.add(unescape(m[1]));
  }
}
// Strings that come from the server's reference data.
for (const k of ['Air temperature', 'Relative humidity', 'Vapor pressure deficit', 'Soil temperature', 'Soil moisture', 'CO₂ concentration', 'Light intensity', 'PAR',
  'Electrical conductivity', 'pH', 'Water tank level', 'Atmospheric pressure', 'Sensor battery', 'Signal strength',
  'Tomato', 'Cucumber', 'Pepper', 'Lettuce', 'Strawberry', 'Basil', 'seedling', 'vegetative', 'flowering', 'fruiting', 'mature', 'establishment',
  '6h', '24h', '7d', '30d', '90d',
  'Edit organisation profile and settings', 'Create, edit, deactivate users and assign farms', 'View farms, greenhouses, devices and measurements',
  'Create, edit and archive farms', 'Create, edit and archive greenhouses', 'Register devices, rotate keys, edit sensors and calibration',
  'Configure environmental thresholds and alert rules', 'View alerts and their history', 'Acknowledge alerts', 'Manually resolve alerts',
  'View historical analysis and reports', 'Export measurements and reports', 'View the security audit log', 'View organisation-wide notification delivery log']) keys.add(k);

const list = [...keys].sort((a, b) => a.localeCompare(b));

if (process.argv.includes('--missing')) {
  // locales.ts is plain data, so it can be loaded directly once the type annotation is stripped.
  const src = readFileSync(path.join(root, 'locales.ts'), 'utf8').replace(/: Record<[^=]*> =/g, ' =');
  const tmp = path.resolve('web/.locales-check.mjs');
  const { writeFileSync, unlinkSync } = await import('node:fs');
  writeFileSync(tmp, src);
  let bad = 0;
  try {
    const { translations } = await import(pathToFileURL(tmp).href);
    for (const lang of ['fr', 'ar']) {
      const missing = list.filter((k) => !(k in translations[lang]));
      const unused = Object.keys(translations[lang]).filter((k) => !keys.has(k));
      console.log(`${lang}: ${list.length - missing.length}/${list.length} translated, ${unused.length} unused`);
      for (const k of missing) { console.log(`  missing: ${k}`); bad++; }
      for (const k of unused) console.log(`  unused:  ${k}`);
    }
  } finally {
    unlinkSync(tmp);
  }
  process.exit(bad ? 1 : 0);
}
console.log(list.join('\n'));

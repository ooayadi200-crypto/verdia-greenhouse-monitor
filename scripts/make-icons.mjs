// Renders the PNG app icons required for PWA installation from web/public/icon.svg, using the
// locally installed Microsoft Edge (no browser download).   Usage: node scripts/make-icons.mjs
import { readFileSync } from 'node:fs';
import { chromium } from '@playwright/test';

const svg = readFileSync('web/public/icon.svg', 'utf8');
const browser = await chromium.launch({ channel: 'msedge' });
const page = await browser.newPage();
async function render(file, size, maskable) {
  await page.setViewportSize({ width: size, height: size });
  // Maskable icons keep the artwork inside the central safe zone on a full-bleed background.
  const inner = maskable ? Math.round(size * 0.72) : size;
  await page.setContent(`<body style="margin:0;width:${size}px;height:${size}px;display:grid;place-items:center;background:${maskable ? '#1f6b4a' : 'transparent'}">
    <div style="width:${inner}px;height:${inner}px">${svg.replace('<svg ', '<svg width="100%" height="100%" ')}</div></body>`);
  await page.screenshot({ path: `web/public/${file}`, omitBackground: !maskable });
  console.log(`wrote web/public/${file}`);
}
await render('icon-192.png', 192, false);
await render('icon-512.png', 512, false);
await render('icon-maskable-512.png', 512, true);
await browser.close();

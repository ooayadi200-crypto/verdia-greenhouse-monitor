import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// Browser tests against the running application (http://localhost:4100 by default), signed in
// with the generated demo accounts. Run `npm run seed` and start the server first.
const creds = JSON.parse(readFileSync(path.resolve(import.meta.dirname, '../../.demo-credentials.json'), 'utf8'));

// The API allows 10 sign-in attempts per minute per client, so each account signs in through the
// form once and later tests reuse that session cookie.
const sessions = new Map<string, Awaited<ReturnType<Page['context']>['cookies']>>();
async function signIn(page: Page, email = 'admin@atlasverde.example') {
  const saved = sessions.get(email);
  if (saved) {
    await page.context().addCookies(saved as any);
    await page.goto('/');
  } else {
    await page.goto('/login');
    await page.getByLabel('E-mail address').fill(email);
    await page.getByLabel('Password').fill(creds.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
  }
  await expect(page.locator('main.main')).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).toContainText(/greenhouse|Welcome/i);
  if (!saved) sessions.set(email, (await page.context().cookies()) as any);
}
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => { if (!localStorage.getItem('verdia.locale')) localStorage.setItem('verdia.locale', 'en'); });
});

test('rejects a wrong password and signs in with the right one', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/login$/);                       // unauthenticated visitors are sent to sign-in
  await page.getByLabel('E-mail address').fill('admin@atlasverde.example');
  await page.getByLabel('Password').fill('definitely-wrong-1');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('alert')).toContainText('Incorrect e-mail or password');
  await signIn(page);
  await expect(page.getByText('Sensors connected')).toBeVisible();
  await expect(page.getByRole('link', { name: /Tomato House A/ }).first()).toBeVisible();
});

test('dashboard shows totals, greenhouse status, alerts and a trend chart without console errors', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(e.message));
  await signIn(page);
  for (const label of ['Farms', 'Greenhouses', 'Within limits', 'Abnormal conditions', 'Critical alerts', 'Sensors connected']) {
    await expect(page.locator('.summary dt', { hasText: label }).first()).toBeVisible();
  }
  await expect(page.getByText(/Last data received/)).toBeVisible();
  await expect(page.getByRole('img', { name: /^Chart:/ })).toBeVisible();
  await expect(page.locator('.range-marker').first()).toBeVisible();
  expect(errors).toEqual([]);
});

test.describe('mobile layout', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test('every main screen fits a phone without horizontal scrolling', async ({ page }) => {
    await signIn(page);
    await expect(page.locator('.tabbar')).toBeVisible();
    await expect(page.locator('.sidebar')).toBeHidden();
    for (const route of ['/', '/greenhouses', '/alerts', '/reports', '/devices', '/settings', '/admin']) {
      await page.goto(route);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await page.waitForLoadState('networkidle').catch(() => undefined);
      expect(await overflow(page), `horizontal overflow on ${route}`).toBeLessThanOrEqual(1);
    }
    // Touch targets in the bottom navigation are comfortably large.
    for (const tab of await page.locator('.tabbar a').all()) {
      const box = (await tab.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.width).toBeGreaterThanOrEqual(44);
    }
  });

  test('greenhouse detail and forms are usable on a phone', async ({ page }) => {
    await signIn(page);
    await page.getByRole('link', { name: /Tomato House A/ }).first().click();
    await expect(page.getByRole('heading', { level: 1, name: 'Tomato House A' })).toBeVisible();
    expect(await overflow(page)).toBeLessThanOrEqual(1);
    await page.getByRole('tab', { name: 'Limits' }).click();
    await page.getByRole('button', { name: 'Add limits' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    const box = (await dialog.boundingBox())!;
    expect(box.width).toBeLessThanOrEqual(375);
    await expect(dialog.getByLabel(/^Minimum/)).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
  });
});

test('desktop layout uses the sidebar', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await signIn(page);
  await expect(page.locator('.sidebar')).toBeVisible();
  await expect(page.locator('.tabbar')).toBeHidden();
  expect(await overflow(page)).toBeLessThanOrEqual(1);
});

test('French and Arabic are available, and Arabic switches the page to right-to-left', async ({ page }) => {
  await signIn(page);
  await page.goto('/settings');
  await page.getByRole('tab', { name: 'Profile' }).click();
  await page.getByLabel('Language').selectOption('fr');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Réglages');
  await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
  await page.getByLabel('Langue').selectOption('ar');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.locator('html')).toHaveAttribute('lang', 'ar');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('الإعدادات');
  await page.goto('/');
  await expect(page.locator('.summary dt').first()).toHaveText('المزارع');
  expect(await overflow(page)).toBeLessThanOrEqual(1);
  // Put the account back to English for the other tests.
  await page.goto('/settings');
  await page.getByRole('tab').nth(2).click();
  await page.locator('select').first().selectOption('en');
});

test('dark mode follows the device setting', async ({ browser }) => {
  const context = await browser.newContext({ colorScheme: 'dark' });
  const page = await context.newPage();
  await page.goto('/login');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(bg).toBe('rgb(14, 21, 18)');
  await context.close();
});

test('a sensor reading appears live, raises an alert, and can be acknowledged from the browser', async ({ page, request }) => {
  await signIn(page);
  const api = page.request;                                         // shares the signed-in session
  const h = { 'x-requested-with': 'verdia' };
  const farms = (await (await api.get('/api/v1/farms')).json()).farms;
  const name = `E2E House ${Date.now()}`;
  const gh = await (await api.post('/api/v1/greenhouses', { headers: h, data: { farmId: farms[0].id, name } })).json();
  const dev = await (await api.post('/api/v1/devices', { headers: h, data: { name: 'E2E node', greenhouseId: gh.id, metrics: ['air_temperature'] } })).json();
  await api.post(`/api/v1/greenhouses/${gh.id}/thresholds`, { headers: h, data: { metricKey: 'air_temperature', warnMin: 15, warnMax: 28, critMax: 34 } });
  try {
    await page.goto(`/greenhouses/${gh.id}`);
    await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
    await expect(page.locator('.page-head .badge').first()).toHaveText('No data yet');

    // The "sensor" reports a normal value, then a critical one. The page is never reloaded.
    const send = (value: number) => request.post('/api/v1/ingest', { headers: { 'x-device-id': dev.deviceUid, 'x-device-key': dev.deviceKey }, data: { readings: [{ metric: 'air_temperature', value }] } });
    expect((await send(22.4)).status()).toBe(202);
    await expect(page.locator('.reading-value').first()).toContainText('22.4', { timeout: 15_000 });
    await expect(page.locator('.page-head .badge').first()).toHaveText('Within limits');
    await page.waitForTimeout(1100);
    expect((await send(36.5)).status()).toBe(202);
    await expect(page.locator('.reading-value').first()).toContainText('36.5', { timeout: 15_000 });
    await expect(page.locator('.reading .badge')).toHaveText('Critically high');
    await expect(page.locator('.page-head .badge').first()).toHaveText('Critical');

    await page.getByRole('link', { name: new RegExp(`Air temperature too high in ${name}`) }).click();
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Air temperature too high');
    await expect(page.getByText('Not acknowledged').first()).toBeVisible();
    await page.getByLabel('Note (optional)').fill('Opened the roof vents');
    await page.getByRole('button', { name: 'Acknowledge', exact: true }).click();
    await expect(page.locator('.page-head .badge').first()).toHaveText('Acknowledged');
    await expect(page.locator('.timeline')).toContainText('Opened the roof vents');
    await expect(page.getByText('In the app, Alert').first()).toBeVisible();     // delivery tracking is shown

    // Recovery closes the alert by itself.
    await page.waitForTimeout(1100);
    await send(23);
    await expect(page.locator('.page-head .badge').first()).toHaveText('Resolved', { timeout: 15_000 });
  } finally {
    await api.post(`/api/v1/devices/${dev.id}/archive`, { headers: h, data: {} });
    await api.post(`/api/v1/greenhouses/${gh.id}/archive`, { headers: h, data: {} });
  }
});

test('a read-only user sees data but no management actions', async ({ page }) => {
  await signIn(page, 'viewer@atlasverde.example');
  await page.goto('/greenhouses');
  await expect(page.getByRole('heading', { level: 2, name: 'Sahel Farm' })).toBeVisible();
  await expect(page.getByText('Cap Bon Farm')).toHaveCount(0);            // not assigned to this user
  await expect(page.getByRole('button', { name: 'Add a farm' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Add a greenhouse' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Administration' })).toHaveCount(0);
  const res = await page.request.post('/api/v1/farms', { headers: { 'x-requested-with': 'verdia' }, data: { name: 'Nope' } });
  expect(res.status()).toBe(403);                                         // and the server refuses anyway
});

test('reports show statistics and export real files', async ({ page }) => {
  await signIn(page);
  await page.goto('/reports');
  await expect(page.getByRole('heading', { level: 2, name: 'Summary by sensor' })).toBeVisible();
  await expect(page.locator('table').first().locator('tbody tr').first()).toBeVisible();
  await expect(page.getByRole('img', { name: 'Alerts per day' })).toBeVisible();
  const [csv] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'CSV' }).click()]);
  expect(csv.suggestedFilename()).toMatch(/^measurements_.*\.csv$/);
  const [xlsx] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'Excel' }).click()]);
  expect(xlsx.suggestedFilename()).toMatch(/^report_.*\.xlsx$/);
  await page.emulateMedia({ media: 'print' });
  await expect(page.locator('.sidebar')).toBeHidden();                    // printable: navigation is removed
  await expect(page.getByRole('heading', { level: 2, name: 'Summary by sensor' })).toBeVisible();
});

test('the app is installable: manifest, icons and service worker', async ({ page }) => {
  await page.goto('/login');
  const manifest = await (await page.request.get('/manifest.webmanifest')).json();
  expect(manifest.display).toBe('standalone');
  for (const icon of manifest.icons) expect((await page.request.get(icon.src)).status(), icon.src).toBe(200);
  expect(manifest.icons.some((i: any) => i.sizes === '512x512' && i.type === 'image/png')).toBe(true);
  const registered = await page.evaluate(async () => { await navigator.serviceWorker.ready; return Boolean(await navigator.serviceWorker.getRegistration()); });
  expect(registered).toBe(true);
});

test('form fields have labels and the page has one main heading', async ({ page }) => {
  await page.goto('/login');
  const unlabeled = await page.evaluate(() => [...document.querySelectorAll('input, select, textarea')].filter((el) => !(el as HTMLInputElement).labels?.length && !el.getAttribute('aria-label')).length);
  expect(unlabeled).toBe(0);
  await signIn(page);
  expect(await page.locator('h1').count()).toBe(1);
  expect(await page.locator('main').count()).toBe(1);
});

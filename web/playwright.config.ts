import { defineConfig } from '@playwright/test';

// Uses the Microsoft Edge already installed on the machine (no browser download).
// Expects the application to be running: `npm run build && npm start` (see TEST_REPORT.md).
export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:4100',
    channel: process.env.E2E_CHANNEL ?? 'msedge',
    viewport: { width: 1280, height: 860 },
    acceptDownloads: true,
  },
});

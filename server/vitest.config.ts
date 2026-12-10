import { defineConfig } from 'vitest/config';
import { adminUrl, testUrl } from './test/env.ts';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: './test/global-setup.ts',
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    env: {
      NODE_ENV: 'test', DATABASE_URL: testUrl, TEST_ADMIN_DATABASE_URL: adminUrl, ALLOW_SIGNUP: 'true', MQTT_PORT: '0',
      APP_URL: 'http://localhost:5183', SMTP_HOST: '', TWILIO_ACCOUNT_SID: '', TELEGRAM_BOT_TOKEN: '', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '',
    },
  },
});

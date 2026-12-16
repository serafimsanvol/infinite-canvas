import { defineConfig, devices } from '@playwright/test';

const PORT = Number(process.env.E2E_PORT ?? '3100');
const BASE_URL = `http://127.0.0.1:${PORT}`;
const REDIS_URL = process.env.REDIS_TEST_URL ?? 'redis://127.0.0.1:6379/15';

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: BASE_URL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    command: 'node packages/server/dist/server.js',
    url: BASE_URL,
    reuseExistingServer: false,
    timeout: 30_000,
    env: {
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: String(PORT),
      REDIS_URL,
      COOLDOWN_MS: '1500',
      LOG_LEVEL: 'warn',
    },
  },
});

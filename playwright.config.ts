import { defineConfig } from '@playwright/test';
export default defineConfig({ testDir: './tests/e2e', timeout: 180000, expect: { timeout: 10000 }, fullyParallel: false, workers: 1,
  use: { baseURL: process.env.TEST_BASE_URL ?? 'http://localhost:8848', headless: true, ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 }, launchOptions: { ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}), ...(process.env.TEST_VIDEO ? { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] } : {}) }, screenshot: 'only-on-failure', trace: 'retain-on-failure' },
  reporter: [['list'], ['html', { open: 'never' }]],
});

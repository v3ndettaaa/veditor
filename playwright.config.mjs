import { defineConfig } from '@playwright/test';

const baseURL = 'http://127.0.0.1:5371';

export default defineConfig({
  testDir: './e2e',
  forbidOnly: !!process.env.CI,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: 'list',
  webServer: {
    command: 'vite preview --mode desktop --host 127.0.0.1 --port 5371 --strictPort --bypass-lock',
    url: baseURL,
  },
  use: {
    baseURL,
    viewport: { width: 1366, height: 850 },
    screenshot: 'only-on-failure',
    launchOptions: {
      executablePath: process.env.CHROMIUM_PATH,
      args: ['--enable-precise-memory-info'],
    },
  },
  projects: [
    { name: 'desktop', testMatch: '**/*.e2e.mjs' },
    { name: 'performance', testMatch: '**/*.perf.mjs', timeout: 180_000 },
  ],
});

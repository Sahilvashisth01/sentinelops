import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests run against a fully started stack (backend + worker + frontend + demo API).
 * Start it with `docker compose up` (UI on :8088) or locally (`npm run dev`, UI on :5173), then:
 *   E2E_BASE_URL=http://localhost:5173 npm run e2e
 * Set PW_CHROME_PATH to use a system Chrome instead of the Playwright-managed browser.
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 5 * 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1, // the scenarios share one demo API whose up/down mode is global
  retries: 0,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:5173',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    ...devices['Desktop Chrome'],
    viewport: { width: 1440, height: 900 },
    launchOptions: process.env.PW_CHROME_PATH ? { executablePath: process.env.PW_CHROME_PATH } : {},
  },
});

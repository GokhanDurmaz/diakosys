import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  // Seeds the deterministic fixture databases and starts the fixture API
  // instances the suites route their /api requests to (analytics: 3100,
  // executions/agents: 3101, overview/backlog: 3103).
  globalSetup: './e2e/global-setup.ts',
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: 'html',
  use: {
    baseURL: 'http://localhost:5173',
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium desktop',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } },
    },
    {
      name: 'chromium laptop',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } },
    },
    {
      name: 'mobile',
      use: { ...devices['iPhone 12'], viewport: { width: 390, height: 844 } },
    },
  ],
  webServer: {
    // The suite is served from the production bundle rather than the Vite dev
    // server. One navigation asks the server for a handful of assets instead of
    // the ~530 individual modules the dev server streams, so several workers can
    // run at once without the machine swapping (see issue #30).
    // `vite preview` applies the same `/api` proxy as `vite`, so the suites that
    // do not stub `/api/**` still reach the API through it.
    command: 'npm run build && vite preview --port 5173',
    url: 'http://localhost:5173',
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});

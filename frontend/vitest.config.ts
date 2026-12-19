import { defineConfig } from 'vitest/config';

/**
 * Unit-test runner for the frontend's pure utilities (pagination math, date
 * formatting). These tests exercise logic only — no DOM, no network — so the
 * lightweight `node` environment is enough and stays fast. Playwright (the
 * `test` script) remains the browser/E2E runner.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
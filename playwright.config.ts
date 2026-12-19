import { defineConfig } from '@playwright/test';

// PW_CHROMIUM can point at an already-installed Chrome for Testing binary.
const executablePath = process.env.PW_CHROMIUM || undefined;

export default defineConfig({
  testDir: 'e2e',
  testMatch: '*.spec.ts',
  timeout: 30_000,
  workers: 1,
  webServer: { command: 'node e2e/server.mjs', url: 'http://localhost:4173/stats', reuseExistingServer: !process.env.CI },
  use: { baseURL: 'http://localhost:4173', launchOptions: { executablePath } },
});

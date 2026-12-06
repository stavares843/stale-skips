// For tests/playwright.test.ts: options come from STALE_SKIPS_TEST_OPTIONS so each
// test can vary them, credentials from its environment pointing at local mocks.
import * as path from 'node:path';
import { defineConfig } from '@playwright/test';

const options = JSON.parse(process.env.STALE_SKIPS_TEST_OPTIONS || '{}');

export default defineConfig({
  testDir: __dirname,
  testMatch: process.env.PW_TEST_MATCH || 'skips.pw.ts',
  outputDir: process.env.PW_OUTPUT_DIR,
  workers: 1,
  retries: 0,
  reporter: [[path.join(__dirname, '..', '..', 'dist', 'lib', 'index.js'), options]],
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
});

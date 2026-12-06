// Used only by tests/playwright.test.js. Reporter options come from
// STALE_SKIPS_TEST_OPTIONS so each test can vary them; credentials and base
// URLs come from the environment that test sets, pointing at local mocks.
const path = require('node:path');
const { defineConfig } = require('@playwright/test');

const options = JSON.parse(process.env.STALE_SKIPS_TEST_OPTIONS || '{}');

module.exports = defineConfig({
  testDir: __dirname,
  testMatch: process.env.PW_TEST_MATCH || 'skips.pw.js',
  outputDir: process.env.PW_OUTPUT_DIR,
  workers: 1,
  retries: 0,
  reporter: [[path.join(__dirname, '..', '..', 'lib', 'index.js'), options]],
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
});

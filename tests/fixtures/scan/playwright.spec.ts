import { test, expect } from '@playwright/test';

test.skip('static skip blocked by PROJ-1', async ({ page }) => {
  await page.goto('/');
});

test.fixme('fixme with details', { tag: ['@smoke', '@PROJ-2'], annotation: { type: 'issue', description: 'https://example.atlassian.net/browse/PROJ-3' } }, async () => {});

test('runtime skip in the body', { annotation: [{ type: 'blocked-by', description: 'example/repo#12' }] }, async ({ browserName }) => {
  test.skip(browserName === 'webkit', 'Safari crash, see PROJ-4');
  expect(1).toBe(1);
});

test('no reason at all', async () => {
  test.skip();
});

test('never skipped', async () => {
  test.skip(false, 'PROJ-99 is not a skip because the condition is false');
});

test.describe('checkout', { tag: '@PROJ-5' }, () => {
  test.skip(true, 'describe level, load time, ISO-8601 dates break it');
  test('pays', async () => {});
});

test.describe('fixture condition', () => {
  test.skip(({ browserName }) => browserName === 'firefox', 'firefox: PROJ-6');
  test('a', async () => {});
});

test.describe.fixme('broken suite', () => {
  test('b', async () => {});
});

// Blocked by PROJ-7: the upload API changed.
test.fail('known failure', async () => {
  throw new Error('x');
});

test('regex and strings that look like calls', async () => {
  const re = /test.skip\(/g;
  const s = "test.skip('not real PROJ-98')";
  const tpl = `it.skip(${'nested'}) PROJ-97`;
  expect(re.test(s + tpl)).toBe(true);
});

test.beforeEach(async ({}, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', 'mobile layout, see #34');
});

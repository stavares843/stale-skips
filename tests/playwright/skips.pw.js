// Used only by tests/playwright.test.js, which runs real Playwright on this
// file with the stale-skips reporter pointed at a local mock Jira and GitHub.
const { test, expect } = require('@playwright/test');

test('renders a page', async ({ page }) => {
  await page.setContent('<h1>checkout</h1>');
  await expect(page.locator('h1')).toHaveText('checkout');
});

test.fixme('static fixme, waiting on PROJ-1', async () => {});

test('runtime skip', async () => {
  test.skip(true, 'blocked by PROJ-2');
});

test('runtime skip, issue in an annotation', { annotation: { type: 'issue', description: 'PROJ-3' } }, async () => {
  test.skip();
});

test.describe('suite', () => {
  // Waiting on example/repo#7
  test.skip(true, 'the whole suite is off');
  test('inner', async () => {});
});

test('no reason given', async () => {
  test.fixme();
});

test('known bug', async () => {
  test.fail(true, 'PROJ-404');
  expect(1).toBe(2);
});

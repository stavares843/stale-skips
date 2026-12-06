// Used only by tests/playwright.test.ts: list mode must report the same
// tests as a real run, once each.
import { test } from '@playwright/test';

test.describe('fnskip', () => {
  test.skip(({ browserName }) => browserName === 'chromium', 'PROJ-1 chromium only');
  test('inner1', async () => {});
  test('inner2', async () => {});
});

test.fixme('static fixme with a body skip', async () => {
  test.skip(true, 'PROJ-2');
});

test.describe.skip('skipped suite', () => {
  test('s1', async () => {
    test.skip(true, 'PROJ-2');
  });
});

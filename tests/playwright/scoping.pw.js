// Used only by tests/playwright.test.js: which comments name the blocker.
const { test } = require('@playwright/test');

test.fixme('static fixme, body comment is not the blocker', async () => {
  // regression guard for PROJ-2, see step #4
});

test.describe.skip('skipped suite', () => {
  test('s1', async () => {
    // this verifies PROJ-2
  });
});

test('runtime skip, comment above names it', async () => {
  // PROJ-1 is why
  test.skip();
});

// Blocked by PROJ-1
test.fixme('covers PROJ-2', async () => {});

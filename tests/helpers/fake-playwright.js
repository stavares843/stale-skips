'use strict';

const path = require('node:path');

const ROOT = path.join(__dirname, '..', 'fake-project');

/**
 * An object shaped like a Playwright TestCase, enough for the reporter.
 * results: [] models a --list run, where nothing executes.
 */
function makeTest({ title, describes = [], project = 'chromium', file = 'checkout.spec.ts', line = 10, annotations = [], tags = [], results = [] }) {
  return {
    title,
    tags,
    annotations,
    location: { file: path.join(ROOT, file), line, column: 5 },
    results: results.map((r) => ({ status: r.status || 'skipped', annotations: r.annotations || [] })),
    titlePath: () => ['', project, file, ...describes, title],
  };
}

/** Run a reporter over fake tests the way Playwright would. */
async function runReporter(reporter, tests, { shard = null } = {}) {
  reporter.onBegin({ rootDir: ROOT, shard }, { allTests: () => tests });
  return reporter.onEnd({ status: 'passed' });
}

module.exports = { makeTest, runReporter, ROOT };

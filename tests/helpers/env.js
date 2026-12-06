'use strict';

const test = require('node:test');

// Variables this package reads. A developer's shell or a CI job can have any
// of them set, so every test file starts from a clean slate.
const READ = /^(JIRA_|LINEAR_|GITHUB_|STALE_SKIPS_|CI$)/;

/** Clear every variable the package reads for the whole file, and restore them after. */
function isolateEnv() {
  const saved = new Map();
  test.before(() => {
    for (const name of Object.keys(process.env)) {
      if (READ.test(name)) {
        saved.set(name, process.env[name]);
        delete process.env[name];
      }
    }
  });
  test.after(() => {
    for (const [name, value] of saved) process.env[name] = value;
  });
}

module.exports = { isolateEnv };

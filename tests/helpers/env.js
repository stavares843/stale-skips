'use strict';

const test = require('node:test');

// Variables this package reads. A developer's shell or a CI job can have any
// of them set, so every test file starts from a clean slate.
const READ = /^(JIRA_|LINEAR_|GITHUB_|STALE_SKIPS_|CI$)/;

// Port 9 (discard) on this machine: connections are refused at once.
const DEAD = 'http://127.0.0.1:9';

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
    // GitHub works without a token and Linear has a default endpoint, so
    // point both at a closed local port: no test can reach a real service.
    process.env.GITHUB_API_URL = DEAD;
    process.env.LINEAR_API_URL = DEAD;
  });
  test.after(() => {
    delete process.env.GITHUB_API_URL;
    delete process.env.LINEAR_API_URL;
    for (const [name, value] of saved) process.env[name] = value;
  });
}

/** An environment with none of the variables this package reads, and no way out. */
function cleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!READ.test(k)) env[k] = v;
  return { ...env, GITHUB_API_URL: DEAD, LINEAR_API_URL: DEAD, ...extra };
}

module.exports = { isolateEnv, cleanEnv, DEAD };

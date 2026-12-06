import test = require('node:test');

// A developer's shell or a CI job can have any of these set, so every test file starts clean.
const READ = /^(JIRA_|LINEAR_|GITHUB_|STALE_SKIPS_|CI$)/;

// Port 9 (discard) on this machine: connections are refused at once.
export const DEAD = 'http://127.0.0.1:9';

/** Clear every variable the package reads for the whole file, and restore them after. */
export function isolateEnv(): void {
  const saved = new Map<string, string | undefined>();
  test.before(() => {
    for (const name of Object.keys(process.env)) {
      if (READ.test(name)) {
        saved.set(name, process.env[name]);
        delete process.env[name];
      }
    }
    // GitHub needs no token and Linear has a default endpoint: point both at a closed port.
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
export function cleanEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) if (!READ.test(k)) env[k] = v;
  return { ...env, GITHUB_API_URL: DEAD, LINEAR_API_URL: DEAD, ...extra };
}

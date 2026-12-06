import test = require('node:test');
import assert = require('node:assert/strict');
import path = require('node:path');
import fs = require('node:fs');
import Reporter = require('stale-skips');
const pkg = require('../package.json');

test('the CommonJS entry is the reporter class, with the building blocks attached', () => {
  assert.equal(typeof Reporter, 'function');
  assert.equal(Reporter.default, Reporter);
  for (const name of ['analyze', 'extractRefs', 'scanFiles', 'findFiles', 'formatMarkdown', 'formatJson', 'mask', 'writeReports']) {
    assert.equal(typeof (Reporter as unknown as Record<string, unknown>)[name], 'function', name);
  }
  assert.equal(require('stale-skips/reporter'), Reporter);
});

test('the ESM entry has the same exports', async () => {
  const mod = await import('stale-skips');
  assert.equal(mod.default, require('stale-skips'));
  assert.equal(mod.extractRefs, require('stale-skips').extractRefs);
  assert.equal(typeof mod.StaleSkipsReporter, 'function');
});

test('every file the manifest points at exists', () => {
  const root = path.join(__dirname, '..');
  const targets: string[] = [pkg.main, pkg.types, ...Object.values(pkg.bin) as string[]];
  // Conditions nest: import and default each carry their own types.
  const walk = (entry: unknown): void => {
    if (typeof entry === 'string') targets.push(entry);
    else for (const v of Object.values(entry as object)) walk(v);
  };
  for (const entry of Object.values(pkg.exports)) walk(entry);
  for (const t of targets) assert.ok(fs.existsSync(path.join(root, t)), t);
  assert.equal(pkg.peerDependenciesMeta['@playwright/test'].optional, true);
});

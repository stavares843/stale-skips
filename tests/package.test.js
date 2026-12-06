'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const pkg = require('../package.json');

test('the CommonJS entry is the reporter class, with the building blocks attached', () => {
  const Reporter = require('stale-skips');
  assert.equal(typeof Reporter, 'function');
  assert.equal(Reporter.default, Reporter);
  for (const name of ['analyze', 'extractRefs', 'scanFiles', 'findFiles', 'formatMarkdown', 'formatJson', 'mask', 'writeReports']) {
    assert.equal(typeof Reporter[name], 'function', name);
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
  const targets = [pkg.main, pkg.types, ...Object.values(pkg.bin)];
  for (const entry of Object.values(pkg.exports)) {
    if (typeof entry === 'string') targets.push(entry);
    else targets.push(...Object.values(entry));
  }
  for (const t of targets) assert.ok(fs.existsSync(path.join(root, t)), t);
  assert.equal(pkg.peerDependenciesMeta['@playwright/test'].optional, true);
});

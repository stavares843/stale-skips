import test = require('node:test');
import assert = require('node:assert/strict');
import path = require('node:path');
import fs = require('node:fs');
import { spawn } from 'node:child_process';
import Reporter = require('stale-skips');
import type { Reporter as PlaywrightReporter } from '@playwright/test/reporter';
const pkg = require('../package.json');

const ROOT = path.join(__dirname, '..');
const BLOCKS = ['analyze', 'extractRefs', 'resolveOptions', 'formatText', 'formatMarkdown', 'formatJson', 'writeReports', 'scanFiles', 'findFiles', 'scanSource', 'mask'];

/** Run a script in a fresh Node, so no module this process already loaded can hide a gap. */
function runNode(script: string): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], { cwd: ROOT });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });
}

test('the CommonJS entry is the reporter class, with the building blocks attached', () => {
  assert.equal(typeof Reporter, 'function');
  assert.equal(Reporter.default, Reporter);
  for (const name of BLOCKS) {
    assert.equal(typeof (Reporter as unknown as Record<string, unknown>)[name], 'function', name);
  }
  assert.equal(require('stale-skips/reporter'), Reporter);
});

test('stale-skips/reporter loaded on its own has every building block its types declare', async () => {
  const script = `const R = require('stale-skips/reporter');
const missing = ${JSON.stringify(BLOCKS)}.filter((n) => typeof R[n] !== 'function');
if (R.default !== R) missing.push('default');
console.log(missing.join(', '));`;
  const { code, output } = await runNode(script);
  assert.equal(code, 0, output);
  assert.equal(output.trim(), '', `missing from stale-skips/reporter: ${output}`);
});

test('the ESM entry has the same exports', async () => {
  const mod = await import('stale-skips');
  assert.equal(mod.default, require('stale-skips'));
  assert.equal(mod.extractRefs, require('stale-skips').extractRefs);
  assert.equal(typeof mod.StaleSkipsReporter, 'function');
});

test('every file the manifest points at exists', () => {
  const targets: string[] = [pkg.main, pkg.types, ...Object.values(pkg.bin) as string[]];
  // Conditions nest: import and default each carry their own types.
  const walk = (entry: unknown): void => {
    if (typeof entry === 'string') targets.push(entry);
    else for (const v of Object.values(entry as object)) walk(v);
  };
  for (const entry of Object.values(pkg.exports)) walk(entry);
  for (const t of targets) assert.ok(fs.existsSync(path.join(ROOT, t)), t);
  assert.equal(pkg.peerDependenciesMeta['@playwright/test'].optional, true);
});

test('the published types never import Playwright, an optional peer', () => {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, d.name);
      if (d.isDirectory()) walk(full);
      else if (/\.d\.m?ts$/.test(d.name) && /@playwright\//.test(fs.readFileSync(full, 'utf8'))) found.push(path.relative(ROOT, full));
    }
  };
  walk(path.join(ROOT, 'dist'));
  assert.deepEqual(found, []);
  // Still usable where Playwright expects a Reporter; checked by the compiler.
  const asPlaywright: PlaywrightReporter = new Reporter({ cacheTtl: 0, outputDir: false });
  assert.equal(typeof asPlaywright.onEnd, 'function');
});

test('the action compiles with the TypeScript version the package builds with, into a temp folder', () => {
  const action = fs.readFileSync(path.join(ROOT, 'action.yml'), 'utf8');
  const pinned = [...action.matchAll(/typescript@([^\s"']+)/g)].map((m) => m[1]);
  assert.deepEqual(pinned, [pkg.devDependencies.typescript.replace(/^[\^~]/, '')]);
  assert.match(action, /--outDir "\$build"/);
  assert.match(action, /mv "\$build" "\$ACTION_PATH\/dist"/);
});

test('packing builds first, publishing builds once before testing, and only the package ships', () => {
  assert.equal(pkg.scripts.prepare, 'npm run build');
  assert.doesNotMatch(pkg.scripts.prepublishOnly, /npm run build/, 'npm test builds already');
  assert.match(pkg.scripts.test, /^npm run build &&/);
  assert.deepEqual(pkg.files, ['dist', 'README.md', 'LICENSE'], 'action.yml runs from a checkout, never from the package');
});

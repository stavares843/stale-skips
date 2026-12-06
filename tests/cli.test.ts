import test = require('node:test');
import assert = require('node:assert/strict');
import fs = require('node:fs');
import os = require('node:os');
import path = require('node:path');
import { main } from '../dist/bin/stale-skips';
import { startMock } from './helpers/mock-server';
import { DEAD } from './helpers/env';

const FIXTURES = path.join(__dirname, '..', 'tests', 'fixtures', 'scan');

function capture() {
  let text = '';
  return { write: (s: string) => { text += s; }, get text() { return text; } };
}

async function mockServices(t: test.TestContext) {
  const jira = await startMock((req) => {
    const key = decodeURIComponent(req.path.split('/').pop()!);
    const done = ['PROJ-1', 'PROJ-41', 'ENG-30'].includes(key);
    return { status: 200, json: { fields: { summary: `About ${key}`, status: { name: done ? 'Done' : 'To Do', statusCategory: { key: done ? 'done' : 'new' } } } } };
  });
  const github = await startMock(() => ({ status: 200, json: { state: 'closed', state_reason: 'not_planned', title: 'Dropped' } }));
  t.after(() => Promise.all([jira.close(), github.close()]));
  return {
    jira,
    github,
    env: { JIRA_BASE_URL: jira.url, JIRA_PAT: 'cli-secret-pat', GITHUB_API_URL: github.url, LINEAR_API_URL: DEAD },
  };
}

async function run(argv: string[], env: Record<string, string | undefined>, cwd = FIXTURES) {
  const stdout = capture();
  const stderr = capture();
  const code = await main(argv, { env, cwd, stdout, stderr });
  return { code, out: stdout.text, err: stderr.text };
}

test('scans fixture files, looks issues up and prints the summary', async (t) => {
  const { env, jira } = await mockServices(t);
  const { code, out } = await run(['mocha.spec.js', 'checkout.cy.js', '--no-cache'], env);
  assert.equal(code, 0);
  assert.match(out, /stale-skips: 6 marked tests \(static scan\), 4 issues checked/);
  assert.match(out, /STALE: the blocking issue is resolved, turn these back on\n {2}checkout\.cy\.js:13 {2}checkout › refunds {2}\[skip\]\n {6}PROJ-41 {2}Done {2}"About PROJ-41"/);
  assert.match(out, /ENG-40 {2}Linear not configured/);
  assert.match(out, /note: Linear is not configured: set LINEAR_API_KEY/);
  assert.ok(!out.includes('cli-secret-pat'));
  assert.equal(jira.requests.length, 3);
});

test('--fail-on stale exits 1; --fail-on untracked honours --allow-untracked', async (t) => {
  const { env } = await mockServices(t);
  assert.equal((await run(['mocha.spec.js', '--fail-on', 'stale', '--no-cache'], env)).code, 1);
  assert.equal((await run(['mocha.spec.js', '--fail-on=untracked', '--no-cache'], env)).code, 1);
  assert.equal((await run(['mocha.spec.js', '--fail-on=untracked', '--allow-untracked', '2', '--no-cache'], env)).code, 0);
  assert.equal((await run(['mocha.spec.js', '--fail-on=untracked', '--allow-untracked', 'mocha.*', '--no-cache'], env)).code, 0);
});

test('a provider that is down does not change the exit code, unless asked', async (t) => {
  const env = { JIRA_BASE_URL: DEAD, JIRA_PAT: 'x', GITHUB_API_URL: DEAD, LINEAR_API_URL: DEAD };
  const r = await run(['jest.test.js', '--fail-on', 'stale', '--no-cache'], env);
  assert.equal(r.code, 0);
  assert.match(r.out, /UNKNOWN/);
  assert.equal((await run(['jest.test.js', '--fail-on-lookup-error', '--no-cache'], env)).code, 1);
});

test('usage errors exit 2', async () => {
  const env = { GITHUB_API_URL: DEAD, LINEAR_API_URL: DEAD };
  assert.equal((await run(['--fail-on', 'everything'], env)).code, 2);
  const unknown = await run(['--nope'], env);
  assert.equal(unknown.code, 2);
  assert.match(unknown.err, /unknown option --nope/);
  assert.equal((await run(['missing-folder'], env)).code, 2);
  assert.equal((await run(['--timeout', 'soon'], env)).code, 2);
  const help = await run(['--help'], env);
  assert.equal(help.code, 0);
  assert.match(help.out, /Usage: stale-skips/);
});

test('the cache is used between CLI runs', async (t) => {
  const { env, jira } = await mockServices(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-skips-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cacheFile = path.join(dir, 'cache.json');
  await run(['playwright.spec.ts', '--cache-file', cacheFile], env);
  const first = jira.requests.length;
  const second = await run(['playwright.spec.ts', '--cache-file', cacheFile], env);
  assert.equal(jira.requests.length, first);
  assert.match(second.out, /from cache/);
});

test('--allow-untracked takes a count or globs, not both', async () => {
  const { code, err } = await run(['mocha.spec.js', '--allow-untracked', '2', '--allow-untracked', 'x/**'], { GITHUB_API_URL: DEAD, LINEAR_API_URL: DEAD });
  assert.equal(code, 2);
  assert.match(err, /either one count or globs, not both/);
});

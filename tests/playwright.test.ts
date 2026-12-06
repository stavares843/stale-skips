// Runs real Playwright (chromium) on tests/playwright/skips.pw.ts with this
// reporter, against a local mock Jira and GitHub. Nothing leaves the machine.

import test = require('node:test');
import assert = require('node:assert/strict');
import fs = require('node:fs');
import os = require('node:os');
import path = require('node:path');
import { spawn } from 'node:child_process';
import { startMock } from './helpers/mock-server';
import { cleanEnv } from './helpers/env';
import type { Report } from '../dist/lib/types';

const JIRA: Record<string, string[]> = { 'PROJ-1': ['Done', 'done'], 'PROJ-2': ['In Progress', 'indeterminate'], 'PROJ-3': ['Done', 'done'] };

function runPlaywright(env: Record<string, string | undefined>, args: string[] = []): Promise<{ code: number | null; output: string }> {
  const cli = require.resolve('@playwright/test/cli');
  const config = path.join(__dirname, '..', 'tests', 'playwright', 'playwright.config.ts');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'test', '-c', config, ...args], { env, cwd: path.join(__dirname, '..') });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });
}

async function setup(t: test.TestContext, options = {}) {
  const jira = await startMock((req) => {
    const key = decodeURIComponent(req.path.split('/').pop()!);
    const s = JIRA[key];
    if (!s) return { status: 404, json: { errorMessages: ['Issue does not exist or you do not have permission to see it.'] } };
    return { status: 200, json: { key, fields: { summary: `About ${key}`, status: { name: s[0], statusCategory: { key: s[1] } } } } };
  });
  const github = await startMock((req) => (req.path === '/repos/example/repo/issues/7'
    ? { status: 200, json: { state: 'closed', state_reason: 'not_planned', title: 'Suite flake', html_url: 'https://github.com/example/repo/issues/7' } }
    : { status: 404, json: { message: 'Not Found' } }));
  t.after(() => Promise.all([jira.close(), github.close()]));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-skips-pw-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = cleanEnv({
    JIRA_BASE_URL: jira.url,
    JIRA_EMAIL: 'qa@example.com',
    JIRA_API_TOKEN: 'e2e-secret-token',
    GITHUB_API_URL: github.url,
    PW_OUTPUT_DIR: path.join(dir, 'test-results'),
    STALE_SKIPS_TEST_OPTIONS: JSON.stringify({ cacheTtl: 0, outputDir: path.join(dir, 'report'), ...options }),
  });
  const readReport = (name = 'stale-skips.json'): Report => JSON.parse(fs.readFileSync(path.join(dir, 'report', name), 'utf8'));
  return { jira, github, env, readReport };
}

const buckets = (report: Report) => Object.fromEntries(report.tests.map((t) => [t.title, t.bucket]));

const EXPECTED = {
  'static fixme, waiting on PROJ-1': 'stale',
  'runtime skip': 'blocked',
  'runtime skip, issue in an annotation': 'stale',
  // example/repo#7 was closed as not planned: a decision, not a re-enable.
  'suite › inner': 'resolved_not_fixed',
  'no reason given': 'untracked',
  'known bug': 'unknown',
};

test('a real run: every marker bucketed, failOn stale fails the run', { timeout: 180_000 }, async (t) => {
  const { jira, env, readReport } = await setup(t, { failOn: ['stale'] });
  const { code, output } = await runPlaywright(env);
  assert.equal(code, 1, output);
  assert.match(output, /2 passed/);
  assert.match(output, /5 skipped/);
  assert.match(output, /stale-skips: 6 marked tests, 5 issues checked/);
  assert.match(output, /failing the run: 2 stale skips/);
  assert.match(output, /RESOLVED_NOT_FIXED: the issue was closed without a fix, needs a decision\n.*suite › inner/);
  assert.ok(!output.includes('e2e-secret-token'));

  const report = readReport();
  assert.equal(report.mode, 'run');
  assert.deepEqual(buckets(report), EXPECTED);
  // The describe-level skip names no issue; the comment above it does.
  const inner = report.tests.find((x) => x.title === 'suite › inner');
  assert.deepEqual(inner!.refs, ['github:example/repo#7']);
  assert.equal(report.issues.find((i) => i.id === 'github:example/repo#7')!.resolution, 'not_planned');
  assert.equal(new Set(jira.requests.map((r) => r.path)).size, jira.requests.length, 'each issue looked up once');
});

test('list mode: nothing runs, runtime skips are found by reading the files', { timeout: 180_000 }, async (t) => {
  const { env, readReport } = await setup(t, { failOn: ['stale'] });
  const { code, output } = await runPlaywright(env, ['--list']);
  assert.equal(code, 1, 'failOn works in list mode too');
  assert.match(output, /Total: 7 tests in 1 file/);
  assert.match(output, /\(list mode\)/);
  const report = readReport();
  assert.equal(report.mode, 'list');
  assert.deepEqual(buckets(report), EXPECTED);
  const origins = Object.fromEntries(report.tests.map((x) => [x.title, x.origin]));
  assert.equal(origins['static fixme, waiting on PROJ-1'], 'list');
  assert.equal(origins['suite › inner'], 'list');
  assert.equal(origins['runtime skip'], 'scan');
  assert.equal(origins['known bug'], 'scan');
  // A skip found in a test body is reported at the test, as in a real run.
  const lines = (r: Report) => Object.fromEntries(r.tests.map((x) => [x.title, x.line]));
  assert.deepEqual(lines(report)['runtime skip'], 12);
});

test('list mode without reading the files sees only the static markers', { timeout: 180_000 }, async (t) => {
  const { env, readReport } = await setup(t, { scanSources: false });
  const { code } = await runPlaywright(env, ['--list']);
  assert.equal(code, 0);
  assert.deepEqual(buckets(readReport()), {
    'static fixme, waiting on PROJ-1': 'stale',
    // Without the comment, the describe-level skip names no issue.
    'suite › inner': 'untracked',
  });
});

test('a shard writes its own report files', { timeout: 180_000 }, async (t) => {
  const { env, readReport } = await setup(t);
  const { code, output } = await runPlaywright(env, ['--shard=1/2']);
  assert.equal(code, 0, output);
  assert.match(output, /shard 1 of 2/);
  const report = readReport('stale-skips-shard-1-of-2.json');
  assert.deepEqual(report.shard, { current: 1, total: 2 });
});

test('a mock that is down: the run still passes, and says why', { timeout: 180_000 }, async (t) => {
  const { env, readReport } = await setup(t, { failOn: ['stale'], timeout: 500 });
  env.JIRA_BASE_URL = 'http://127.0.0.1:9';
  env.GITHUB_API_URL = 'http://127.0.0.1:9';
  const { code, output } = await runPlaywright(env);
  assert.equal(code, 0, output);
  const report = readReport();
  assert.equal(report.counts.stale, 0);
  // Each provider's first wave fails on its own; anything after it is not sent.
  assert.ok(report.issues.length > 0);
  assert.ok(report.issues.every((i) => i.error && ['network', 'not_sent'].includes(i.error!.kind)));
});

const SCOPING = {
  'static fixme, body comment is not the blocker': 'untracked',
  'skipped suite › s1': 'untracked',
  'runtime skip, comment above names it': 'stale',
  'covers PROJ-2': 'stale',
};

for (const args of [[], ['--list']]) {
  test(`comments inside a test or describe body are not the blocker (${args.length ? 'list' : 'run'} mode)`, { timeout: 180_000 }, async (t) => {
    const { env, readReport } = await setup(t);
    env.PW_TEST_MATCH = 'scoping.pw.ts';
    const { code, output } = await runPlaywright(env, args);
    assert.equal(code, 0, output);
    const report = readReport();
    assert.deepEqual(buckets(report), SCOPING);
    // A comment above the call comes before the title: the title names the
    // ticket the test covers, the comment the one blocking it.
    assert.deepEqual(report.tests.find((x) => x.title === 'covers PROJ-2')!.refs, ['jira:PROJ-1']);
    assert.ok(!report.issues.some((i) => i.provider === 'github'), 'step #4 in a comment is not an issue');
  });
}

const LISTMODE = {
  'fnskip › inner1': 'stale',
  'fnskip › inner2': 'stale',
  'static fixme with a body skip': 'untracked',
  'skipped suite › s1': 'untracked',
};

test('list mode reports the same tests as a real run, each once', { timeout: 180_000 }, async (t) => {
  const { env, readReport } = await setup(t);
  env.PW_TEST_MATCH = 'listmode.pw.ts';
  const byMode: Record<string, unknown> = {};
  for (const args of [[], ['--list']] as string[][]) {
    const { code, output } = await runPlaywright(env, args);
    assert.equal(code, 0, output);
    const report = readReport();
    assert.equal(report.tests.length, 4, `${args.join(' ') || 'run'}: ${report.tests.map((x) => x.title).join(', ')}`);
    assert.deepEqual(buckets(report), LISTMODE);
    byMode[args.length ? 'list' : 'run'] = Object.fromEntries(report.tests.map((x) => [x.title, [x.line, x.refs]]));
  }
  assert.deepEqual(byMode.list, byMode.run, 'same lines and issues in both modes');
});

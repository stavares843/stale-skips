import test = require('node:test');
import assert = require('node:assert/strict');
import Reporter = require('../dist/lib');
import { makeTest, runReporter } from './helpers/fake-playwright';
import type { FakeTest } from './helpers/fake-playwright';
import { startMock } from './helpers/mock-server';
import { isolateEnv } from './helpers/env';

isolateEnv();

const STATUS: Record<string, string[]> = {
  'PROJ-1': ['Done', 'done'],
  'PROJ-2': ['In Progress', 'indeterminate'],
  'PROJ-3': ['Closed', 'done'],
};

async function setup(t: test.TestContext) {
  const jira = await startMock((req) => {
    const key = decodeURIComponent(req.path.split('/').pop()!);
    const s = STATUS[key];
    if (!s) return { status: 404, json: { errorMessages: ['Issue does not exist'] } };
    return { status: 200, json: { key, fields: { summary: `Summary of ${key}`, status: { name: s[0], statusCategory: { key: s[1] } } } } };
  });
  t.after(() => jira.close());
  process.env.JIRA_BASE_URL = jira.url;
  process.env.JIRA_PAT = 'super-secret-pat';
  t.after(() => {
    delete process.env.JIRA_BASE_URL;
    delete process.env.JIRA_PAT;
  });
  const lines: string[] = [];
  t.mock.method(console, 'log', (m: unknown) => lines.push(String(m)));
  t.mock.method(console, 'warn', (m: unknown) => lines.push(String(m)));
  return { jira, output: () => lines.join('\n') };
}

const loc = (line: number) => ({ file: '/x/checkout.spec.ts', line, column: 3 });

test('buckets the markers of a run and prints a summary', async (t) => {
  const { jira, output } = await setup(t);
  const reporter = new Reporter({ cacheTtl: 0, outputDir: false });
  const tests = [
    makeTest({ title: 'applies a discount', line: 10, annotations: [{ type: 'fixme', description: 'blocked by PROJ-1', location: loc(11) }], results: [{}] }),
    makeTest({ title: 'shows the cart', line: 20, annotations: [{ type: 'issue', description: 'PROJ-2' }, { type: 'skip', location: loc(21) }], results: [{}] }),
    makeTest({ title: 'pays', line: 30, tags: ['@PROJ-3'], results: [{ annotations: [{ type: 'skip', description: 'flaky on CI' }] }] }),
    makeTest({ title: 'on webkit only', line: 40, annotations: [{ type: 'skip', description: 'not supported here' }], results: [{}] }),
    makeTest({ title: 'gone', line: 50, annotations: [{ type: 'fail', description: 'PROJ-404 known bug' }], results: [{ status: 'passed' }] }),
    makeTest({ title: 'passes', line: 60, annotations: [{ type: 'issue', description: 'PROJ-2' }], results: [{ status: 'passed' }] }),
    makeTest({ title: 'serial follower', line: 70, results: [{ status: 'skipped' }] }),
  ];
  const result = await runReporter(reporter, tests);
  assert.equal(result, undefined, 'failOn is empty by default');
  const r = reporter.report!;
  assert.equal(r.mode, 'run');
  assert.deepEqual(Object.fromEntries(r.tests.map((x) => [x.title, x.bucket])), {
    'applies a discount': 'stale',
    'shows the cart': 'blocked',
    pays: 'stale',
    'on webkit only': 'untracked',
    gone: 'unknown',
  });
  assert.equal(r.tests.find((x) => x.title === 'applies a discount')!.markerLine, 11);
  assert.equal(jira.requests.length, 4, 'one lookup per unique issue');
  const out = output();
  assert.match(out, /stale-skips: 5 marked tests, 4 issues checked/);
  assert.match(out, /STALE: the blocking issue is resolved, turn these back on\n {2}tests\/fake-project\/checkout\.spec\.ts:10 {2}applies a discount {2}\[fixme\]\n {6}PROJ-1 {2}Done {2}"Summary of PROJ-1"/);
  assert.match(out, /PROJ-404 {2}not found: Jira PROJ-404: HTTP 404: Issue does not exist/);
  assert.match(out, /reason: "not supported here"/);
  assert.ok(!out.includes('super-secret-pat'));
});

test('failOn stale makes the run fail', async (t) => {
  const { output } = await setup(t);
  const reporter = new Reporter({ failOn: ['stale'], cacheTtl: 0, outputDir: false });
  const result = await runReporter(reporter, [makeTest({ title: 'a', annotations: [{ type: 'skip', description: 'PROJ-1' }] })]);
  assert.deepEqual(result, { status: 'failed' });
  assert.match(output(), /failing the run: 1 stale skip/);
});

test('list mode: tests without results, deduplicated across projects', async (t) => {
  const { jira } = await setup(t);
  const reporter = new Reporter({ cacheTtl: 0, outputDir: false, scanSources: false });
  const a = { title: 'a', annotations: [{ type: 'skip', description: 'PROJ-2' }] };
  await runReporter(reporter, [makeTest({ ...a, project: 'chromium' }), makeTest({ ...a, project: 'firefox' })]);
  assert.equal(reporter.report!.mode, 'list');
  assert.equal(reporter.report!.tests.length, 1);
  assert.deepEqual(reporter.report!.tests[0].projects, ['chromium', 'firefox']);
  assert.equal(jira.requests.length, 1);
});

test('a provider that is down never fails the run, unless failOnLookupError', async (t) => {
  const { output } = await setup(t);
  process.env.JIRA_BASE_URL = 'http://127.0.0.1:9';
  const tests = [makeTest({ title: 'a', annotations: [{ type: 'skip', description: 'PROJ-1' }] })];
  assert.equal(await runReporter(new Reporter({ cacheTtl: 0, outputDir: false, failOn: ['stale'] }), tests), undefined);
  assert.match(output(), /UNKNOWN: the issue could not be checked/);
  const strict = new Reporter({ cacheTtl: 0, outputDir: false, failOnLookupError: true });
  assert.deepEqual(await runReporter(strict, tests), { status: 'failed' });
});

test('a shard says so in the summary', async (t) => {
  const { output } = await setup(t);
  await runReporter(new Reporter({ cacheTtl: 0, outputDir: false }), [makeTest({ title: 'a', annotations: [{ type: 'skip' }] })], { shard: { current: 2, total: 3 } });
  assert.match(output(), /1 marked test \(list mode, shard 2 of 3\)/);
});

test('bad options throw at construction', () => {
  // @ts-expect-error not a bucket
  assert.throws(() => new Reporter({ failOn: 'everything' }), /failOn/);
  // @ts-expect-error credentials are never options
  assert.throws(() => new Reporter({ token: 'x' }), /must not be passed as an option/);
});

test('only skip, fixme and fail are markers; a title key is a fallback only', async (t) => {
  await setup(t);
  const reporter = new Reporter({ cacheTtl: 0, outputDir: false, scanSources: false });
  await runReporter(reporter, [
    makeTest({ title: 'slow only PROJ-1', line: 10, annotations: [{ type: 'slow' }] }),
    makeTest({ title: 'covers PROJ-2', line: 20, annotations: [{ type: 'skip', description: 'blocked by PROJ-1' }] }),
    makeTest({ title: 'title only PROJ-3', line: 30, annotations: [{ type: 'skip' }] }),
  ]);
  assert.deepEqual(reporter.report!.tests.map((x) => [x.title, x.refs]), [
    ['covers PROJ-2', ['jira:PROJ-1']],
    ['title only PROJ-3', ['jira:PROJ-3']],
  ]);
});

test('an internal error fails the run only with failOnLookupError', async (t) => {
  await setup(t);
  // A test whose titlePath throws, cast past the fake's shape.
  const broken = [{ title: 'x', annotations: [{ type: 'skip' }], results: [], titlePath: () => { throw new Error('boom'); } }] as unknown as FakeTest[];
  assert.equal(await runReporter(new Reporter({ cacheTtl: 0, outputDir: false, scanSources: false }), broken), undefined);
  assert.deepEqual(await runReporter(new Reporter({ cacheTtl: 0, outputDir: false, scanSources: false, failOnLookupError: true }), broken), { status: 'failed' });
});

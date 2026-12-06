import test = require('node:test');
import assert = require('node:assert/strict');
import { lookupAll, createProviders, routeRef, normaliseDoneStatuses } from '../dist/lib/lookup';
import { startMock, deadUrl } from './helpers/mock-server';
import type { MockAnswer } from './helpers/mock-server';
import type { Providers } from '../dist/lib/lookup';
import type { Entry, IssueRef, RawRef } from '../dist/lib/types';
import { analyze } from '../dist/lib/analyze';
import { resolveOptions } from '../dist/lib/options';
import { formatText, formatMarkdown } from '../dist/lib/format';
import { refsForTest } from '../dist/lib/collect';
import { scanSource } from '../dist/lib/scan';

const jiraRefs = (n: number): IssueRef[] => Array.from({ length: n }, (_, i) => ({ provider: 'jira', key: `PROJ-${i + 1}` }));

test('a refused connection stops further calls to that provider only', async (t) => {
  const gh = await startMock(() => ({ status: 200, json: { state: 'open', title: 'x' } }));
  t.after(() => gh.close());
  const providers = createProviders({ JIRA_BASE_URL: await deadUrl(), JIRA_PAT: 'pat', GITHUB_API_URL: gh.url });
  const refs: IssueRef[] = [...jiraRefs(6), { provider: 'github', repo: 'example/repo', number: 1 }];
  const results = await lookupAll(refs, { providers });
  const kinds = jiraRefs(6).map((r) => results.get(`jira:${r.key}`)!.error!.kind);
  // Up to four lookups are in flight at once, so the first wave can fail on
  // its own; everything after it is not sent.
  assert.ok(kinds.filter((k) => k === 'network').length <= 4);
  assert.ok(kinds.filter((k) => k === 'not_sent').length >= 2);
  assert.match(results.get('jira:PROJ-6')!.error!.message, /Jira calls stopped after an earlier failure/);
  assert.equal(results.get('github:example/repo#1')!.status, 'open', 'GitHub is unaffected');
});

test('a 404 is about one issue and does not trip the breaker', async (t) => {
  const server = await startMock(() => ({ status: 404, json: {} }));
  t.after(() => server.close());
  const providers = createProviders({ JIRA_BASE_URL: server.url, JIRA_PAT: 'pat' });
  const results = await lookupAll(jiraRefs(8), { providers });
  assert.equal(server.requests.length, 8);
  assert.ok([...results.values()].every((x) => x.error!.kind === 'not_found'));
});

test('a 5xx trips the breaker: at most one wave of requests is sent', async (t) => {
  const server = await startMock(() => ({ status: 503, json: {} }));
  t.after(() => server.close());
  const providers = createProviders({ JIRA_BASE_URL: server.url, JIRA_PAT: 'pat' });
  const results = await lookupAll(jiraRefs(8), { providers });
  assert.ok(server.requests.length <= 4, `sent ${server.requests.length}`);
  const kinds = [...results.values()].map((x) => x.error!.kind);
  assert.ok(kinds.includes('http'));
  assert.equal(kinds.filter((k) => k === 'not_sent').length, 8 - server.requests.length);
});

test('a hanging server costs one timeout, and the total budget caps the run', async (t) => {
  const server = await startMock(() => ({ status: 200, delay: 5000, json: {} }));
  t.after(() => server.close());
  const providers = createProviders({ JIRA_BASE_URL: server.url, JIRA_PAT: 'pat' });
  const started = Date.now();
  const results = await lookupAll(jiraRefs(10), { providers, timeout: 300, totalTimeout: 10_000 });
  assert.ok(Date.now() - started < 2000, 'no more than one wave of timeouts');
  const kinds = [...results.values()].map((x) => x.error!.kind);
  assert.ok(kinds.includes('timeout'));
  assert.ok(kinds.includes('not_sent'));

  const started2 = Date.now();
  const budget = await lookupAll(jiraRefs(3), { providers, timeout: 5000, totalTimeout: 250 });
  assert.ok(Date.now() - started2 < 2000);
  assert.ok([...budget.values()].every((x) => x.error!.kind === 'budget'));
});

test('a provider that is not configured gives not_configured, without a request', async () => {
  const providers = createProviders({});
  const results = await lookupAll([{ provider: 'jira', key: 'PROJ-1' }, { provider: 'linear', key: 'ENG-1' }], { providers });
  assert.equal(results.get('jira:PROJ-1')!.error!.kind, 'not_configured');
  assert.match(results.get('linear:ENG-1')!.error!.message, /LINEAR_API_KEY/);
});

test('routing of bare keys', () => {
  const both = createProviders({ JIRA_BASE_URL: 'https://example.atlassian.net', JIRA_PAT: 'x', LINEAR_API_KEY: 'y' });
  const onlyLinear = createProviders({ LINEAR_API_KEY: 'y' });
  const r = (ref: RawRef, providers: Providers, extra = {}) => routeRef(ref, { providers, ...extra }).provider;
  assert.equal(r({ key: 'PROJ-1' }, both), 'jira');
  assert.equal(r({ key: 'ENG-1' }, both, { linearTeams: new Set(['ENG']) }), 'linear');
  assert.equal(r({ key: 'ENG-1', hint: 'linear' }, both), 'linear');
  assert.equal(r({ key: 'ENG-1' }, onlyLinear), 'linear');
  assert.equal(r({ key: 'ENG-1' }, onlyLinear, { jiraProjects: new Set(['ENG']) }), 'jira');
  assert.equal(r({ provider: 'github', repo: 'a/b', number: 1 }, both), 'github');
});

test('doneStatuses accepts a list or one per provider', () => {
  const all = normaliseDoneStatuses(['Done', ' Released ']);
  assert.ok(all.jira!.has('released') && all.github!.has('done'));
  const per = normaliseDoneStatuses({ linear: ['Merged'] });
  assert.ok(per.linear!.has('merged'));
  assert.equal(per.jira, undefined);
  assert.throws(() => normaliseDoneStatuses({ gitlab: ['x'] }), /unknown provider/);
  assert.throws(() => normaliseDoneStatuses('Done'), /array/);
});

test('a slow provider cannot starve another; budget-starved issues are listed', async (t) => {
  const jira = await startMock(() => ({ status: 200, delay: 600, json: { fields: { summary: 's', status: { name: 'Open', statusCategory: { key: 'new' } } } } }));
  const gh = await startMock(() => ({ status: 200, json: { state: 'closed', state_reason: 'completed', title: 't' } }));
  t.after(() => Promise.all([jira.close(), gh.close()]));
  const env = { JIRA_BASE_URL: jira.url, JIRA_PAT: 'pat-12345', GITHUB_API_URL: gh.url, LINEAR_API_URL: 'http://127.0.0.1:9' };
  const entries: Entry[] = [];
  for (let i = 1; i <= 12; i++) entries.push({ file: 'a', line: i, title: `j${i}`, kind: 'skip', rawRefs: [{ key: `PROJ-${i}` }], origin: 'scan' });
  // The GitHub issue comes last: with one shared pool it waited behind every Jira lookup.
  entries.push({ file: 'a', line: 99, title: 'gh', kind: 'skip', rawRefs: [{ provider: 'github', repo: 'o/r', number: 1 }], origin: 'scan' });

  const config = resolveOptions({ cacheTtl: 0, timeout: 1000, totalTimeout: 1500, failOn: ['stale'] }, env);
  const started = Date.now();
  const report = await analyze(entries, config, { env });
  assert.ok(Date.now() - started < 3000);
  const ghIssue = report.issues.find((i) => i.provider === 'github');
  assert.equal(ghIssue!.status, 'closed', 'GitHub was asked at once, beside Jira');
  assert.equal(report.counts.stale, 1);
  assert.ok(report.budget!.starved.length >= 1, 'the third Jira wave ran out of time');
  assert.ok(report.budget!.starved.every((l) => /^PROJ-\d+$/.test(l)));
  assert.equal(report.budget!.totalTimeout, 1500);
  assert.deepEqual(report.failures, ['1 stale skip: the blocking issue is resolved'], 'budget does not fail the run by default');
  assert.match(formatText(report), new RegExp(`\\n\\nBUDGET: ${report.budget!.starved.length} issues? not checked, the total time budget of 1500 ms ran out: PROJ-`));
  assert.match(formatMarkdown(report), /\*\*BUDGET: \d+ issues? not checked/);

  const strict = await analyze(entries, resolveOptions({ cacheTtl: 0, timeout: 1000, totalTimeout: 1500, failOnBudget: true }, env), { env });
  assert.match(strict.failures.join(), /issues? not checked: the total time budget of 1500 ms ran out/);
  // @ts-expect-error not a boolean
  assert.throws(() => resolveOptions({ failOnBudget: 'yes' }, {}), /failOnBudget must be true or false/);
});

test('up to four requests per provider are in flight at once', async (t) => {
  let inFlight = 0;
  let most = 0;
  const server = await startMock(async () => {
    inFlight++;
    most = Math.max(most, inFlight);
    await new Promise((r) => setTimeout(r, 100));
    inFlight--;
    return { status: 200, json: { fields: { status: { name: 'Open', statusCategory: { key: 'new' } } } } };
  });
  t.after(() => server.close());
  const providers = createProviders({ JIRA_BASE_URL: server.url, JIRA_PAT: 'pat' });
  await lookupAll(jiraRefs(10), { providers });
  assert.equal(most, 4);
});

// Every way a provider says it is overloaded or rate limited stops further
// calls to it: at most one wave of four requests is sent, the rest are not.
async function expectTrip(t: test.TestContext, providerEnv: (url: string) => Record<string, string>, refs: IssueRef[], answer: MockAnswer) {
  const server = await startMock(() => answer);
  t.after(() => server.close());
  const providers = createProviders(providerEnv(server.url));
  const results = await lookupAll(refs, { providers });
  assert.ok(server.requests.length <= 4, `sent ${server.requests.length}`);
  const kinds = [...results.values()].map((x) => x.error && x.error.kind);
  assert.equal(kinds.filter((k) => k === 'not_sent').length, refs.length - server.requests.length);
  return results;
}

const ghRefs = (n: number): IssueRef[] => Array.from({ length: n }, (_, i) => ({ provider: 'github', repo: 'example/repo', number: i + 1 }));
const linRefs = (n: number): IssueRef[] => Array.from({ length: n }, (_, i) => ({ provider: 'linear', key: `ENG-${i + 1}` }));
const jiraEnv = (url: string) => ({ JIRA_BASE_URL: url, JIRA_PAT: 'pat' });
const ghEnv = (url: string) => ({ GITHUB_API_URL: url });
const linEnv = (url: string) => ({ LINEAR_API_KEY: 'k', LINEAR_API_URL: url });

test('breaker: a raw 5xx trips it even when the provider reads the body as something else', async (t) => {
  const results = await expectTrip(t, linEnv, linRefs(8), { status: 500, json: { errors: [{ message: 'Entity not found' }] } });
  assert.ok([...results.values()].some((r) => r.error!.kind === 'not_found'));
});

test('breaker: a 429 trips it', async (t) => {
  const results = await expectTrip(t, jiraEnv, jiraRefs(8), { status: 429, json: {} });
  assert.ok([...results.values()].some((r) => r.error!.kind === 'http' && /HTTP 429/.test(r.error!.message)));
});

test('breaker: GitHub 403 with x-ratelimit-remaining 0 trips it', async (t) => {
  await expectTrip(t, ghEnv, ghRefs(8), { status: 403, headers: { 'x-ratelimit-remaining': '0' }, json: { message: 'API rate limit exceeded' } });
});

test('breaker: GitHub 403 with retry-after trips it', async (t) => {
  const results = await expectTrip(t, ghEnv, ghRefs(8), { status: 403, headers: { 'retry-after': '60' }, json: { message: 'slow down' } });
  assert.ok([...results.values()].some((r) => /rate limited \(HTTP 403\)/.test(r.error!.message)));
});

test('breaker: GitHub 403 with a secondary rate limit message trips it', async (t) => {
  await expectTrip(t, ghEnv, ghRefs(8), { status: 403, json: { message: 'You have exceeded a secondary rate limit. Please wait a few minutes.' } });
});

test('breaker: a plain GitHub 403 is about one issue and does not trip it', async (t) => {
  const server = await startMock(() => ({ status: 403, json: { message: 'Resource not accessible by integration' } }));
  t.after(() => server.close());
  const results = await lookupAll(ghRefs(8), { providers: createProviders(ghEnv(server.url)) });
  assert.equal(server.requests.length, 8);
  assert.ok([...results.values()].every((r) => r.error!.kind === 'no_access'));
});

test('breaker: Linear RATELIMITED trips it, with HTTP 429 or 400', async (t) => {
  for (const status of [429, 400]) {
    const results = await expectTrip(t, linEnv, linRefs(8), { status, json: { errors: [{ message: 'Rate limit exceeded', extensions: { code: 'RATELIMITED' } }] } });
    assert.ok([...results.values()].some((r) => r.error!.kind === 'http' && /rate limited/.test(r.error!.message)));
  }
});

test('routing: JIRA_BASE_URL without credentials still means Jira, reported as not configured', async () => {
  const jiraHalf = createProviders({ JIRA_BASE_URL: 'https://example.atlassian.net', LINEAR_API_KEY: 'y', LINEAR_API_URL: 'http://127.0.0.1:9' });
  const ref = routeRef({ key: 'PROJ-1' }, { providers: jiraHalf });
  assert.equal(ref.provider, 'jira');
  const results = await lookupAll([ref], { providers: jiraHalf });
  assert.equal(results.get('jira:PROJ-1')!.error!.kind, 'not_configured');
  assert.match(results.get('jira:PROJ-1')!.error!.message, /JIRA_EMAIL/);
  assert.equal(routeRef({ key: 'PROJ-1' }, { providers: createProviders({}) }).provider, 'jira');
});

test('a provider hint survives deduplication by id', () => {
  const config = resolveOptions({ cacheTtl: 0 }, {});
  const refs = refsForTest({
    markers: [{ type: 'skip', description: 'blocked by ENG-1' }],
    annotations: [{ type: 'linear', description: 'ENG-1' }],
    tags: [],
  }, config);
  assert.deepEqual(refs, [{ provider: undefined, key: 'ENG-1', hint: 'linear' }]);
  const src = "test('a', { annotation: { type: 'linear', description: 'ENG-2' } }, async () => {\n  test.skip(true, 'ENG-2');\n});";
  assert.deepEqual(scanSource(src, 'x.spec.js', config)[0].rawRefs, [{ provider: undefined, key: 'ENG-2', hint: 'linear' }]);
});

test('each provider has its own breaker: GitHub tripping does not stop Jira or Linear', async (t) => {
  const gh = await startMock(() => ({ status: 503, json: {} }));
  // Jira and Linear's later waves start after GitHub tripped; a shared breaker
  // would stop them too.
  const jira = await startMock(() => ({ status: 200, delay: 150, json: { fields: { summary: 's', status: { name: 'Open', statusCategory: { key: 'new' } } } } }));
  const lin = await startMock(() => ({ status: 200, delay: 150, json: { data: { issue: { identifier: 'ENG-1', title: 't', url: 'https://linear.app/x/issue/ENG-1', state: { name: 'Todo', type: 'unstarted' } } } } }));
  t.after(() => Promise.all([gh.close(), jira.close(), lin.close()]));
  const providers = createProviders({ ...ghEnv(gh.url), ...jiraEnv(jira.url), ...linEnv(lin.url) });
  const results = await lookupAll([...ghRefs(8), ...jiraRefs(8), ...linRefs(8)], { providers });

  assert.ok(gh.requests.length <= 4, `GitHub sent ${gh.requests.length}`);
  assert.ok(ghRefs(8).some((r) => results.get(`github:${r.repo}#${r.number}`)!.error!.kind === 'not_sent'), 'GitHub tripped');
  assert.equal(jira.requests.length, 8, 'every Jira lookup was sent');
  assert.equal(lin.requests.length, 8, 'every Linear lookup was sent');
  for (const r of [...jiraRefs(8), ...linRefs(8)]) {
    const rec = results.get(`${r.provider}:${r.key}`)!;
    assert.equal(rec.found, true, `${rec.id}: ${rec.error && rec.error!.message}`);
  }
});

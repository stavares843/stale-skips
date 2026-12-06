'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { lookupAll, createProviders, routeRef, normaliseDoneStatuses } = require('../lib/lookup');
const { startMock, deadUrl } = require('./helpers/mock-server');

const jiraRefs = (n) => Array.from({ length: n }, (_, i) => ({ provider: 'jira', key: `PROJ-${i + 1}` }));

test('a refused connection stops further calls to that provider only', async (t) => {
  const gh = await startMock(() => ({ status: 200, json: { state: 'open', title: 'x' } }));
  t.after(() => gh.close());
  const providers = createProviders({ JIRA_BASE_URL: await deadUrl(), JIRA_PAT: 'pat', GITHUB_API_URL: gh.url });
  const refs = [...jiraRefs(6), { provider: 'github', repo: 'example/repo', number: 1 }];
  const results = await lookupAll(refs, { providers });
  const kinds = jiraRefs(6).map((r) => results.get(`jira:${r.key}`).error.kind);
  // Up to four lookups are in flight at once, so the first wave can fail on
  // its own; everything after it is not sent.
  assert.ok(kinds.filter((k) => k === 'network').length <= 4);
  assert.ok(kinds.filter((k) => k === 'not_sent').length >= 2);
  assert.match(results.get('jira:PROJ-6').error.message, /Jira calls stopped after an earlier failure/);
  assert.equal(results.get('github:example/repo#1').status, 'open', 'GitHub is unaffected');
});

test('a 404 is about one issue and does not trip the breaker', async (t) => {
  const server = await startMock(() => ({ status: 404, json: {} }));
  t.after(() => server.close());
  const providers = createProviders({ JIRA_BASE_URL: server.url, JIRA_PAT: 'pat' });
  const results = await lookupAll(jiraRefs(8), { providers });
  assert.equal(server.requests.length, 8);
  assert.ok([...results.values()].every((x) => x.error.kind === 'not_found'));
});

test('a 5xx trips the breaker: at most one wave of requests is sent', async (t) => {
  const server = await startMock(() => ({ status: 503, json: {} }));
  t.after(() => server.close());
  const providers = createProviders({ JIRA_BASE_URL: server.url, JIRA_PAT: 'pat' });
  const results = await lookupAll(jiraRefs(8), { providers });
  assert.ok(server.requests.length <= 4, `sent ${server.requests.length}`);
  const kinds = [...results.values()].map((x) => x.error.kind);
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
  const kinds = [...results.values()].map((x) => x.error.kind);
  assert.ok(kinds.includes('timeout'));
  assert.ok(kinds.includes('not_sent'));

  const started2 = Date.now();
  const budget = await lookupAll(jiraRefs(3), { providers, timeout: 5000, totalTimeout: 250 });
  assert.ok(Date.now() - started2 < 2000);
  assert.ok([...budget.values()].every((x) => x.error.kind === 'budget'));
});

test('a provider that is not configured gives not_configured, without a request', async () => {
  const providers = createProviders({});
  const results = await lookupAll([{ provider: 'jira', key: 'PROJ-1' }, { provider: 'linear', key: 'ENG-1' }], { providers });
  assert.equal(results.get('jira:PROJ-1').error.kind, 'not_configured');
  assert.match(results.get('linear:ENG-1').error.message, /LINEAR_API_KEY/);
});

test('routing of bare keys', () => {
  const both = createProviders({ JIRA_BASE_URL: 'https://example.atlassian.net', JIRA_PAT: 'x', LINEAR_API_KEY: 'y' });
  const onlyLinear = createProviders({ LINEAR_API_KEY: 'y' });
  const r = (ref, providers, extra = {}) => routeRef(ref, { providers, ...extra }).provider;
  assert.equal(r({ key: 'PROJ-1' }, both), 'jira');
  assert.equal(r({ key: 'ENG-1' }, both, { linearTeams: new Set(['ENG']) }), 'linear');
  assert.equal(r({ key: 'ENG-1', hint: 'linear' }, both), 'linear');
  assert.equal(r({ key: 'ENG-1' }, onlyLinear), 'linear');
  assert.equal(r({ key: 'ENG-1' }, onlyLinear, { jiraProjects: new Set(['ENG']) }), 'jira');
  assert.equal(r({ provider: 'github', repo: 'a/b', number: 1 }, both), 'github');
});

test('doneStatuses accepts a list or one per provider', () => {
  const all = normaliseDoneStatuses(['Done', ' Released ']);
  assert.ok(all.jira.has('released') && all.github.has('done'));
  const per = normaliseDoneStatuses({ linear: ['Merged'] });
  assert.ok(per.linear.has('merged'));
  assert.equal(per.jira, undefined);
  assert.throws(() => normaliseDoneStatuses({ gitlab: ['x'] }), /unknown provider/);
  assert.throws(() => normaliseDoneStatuses('Done'), /array/);
});

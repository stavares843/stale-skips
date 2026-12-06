'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const github = require('../lib/providers/github');
const { request } = require('../lib/http');
const { startMock } = require('./helpers/mock-server');

const ISSUES = {
  1: { state: 'closed', state_reason: 'completed', title: 'Fixed bug', html_url: 'https://github.com/example/repo/issues/1' },
  2: { state: 'closed', state_reason: 'not_planned', title: 'Wontfix', html_url: 'https://github.com/example/repo/issues/2' },
  3: { state: 'open', state_reason: null, title: 'Still broken', html_url: 'https://github.com/example/repo/issues/3' },
  // Pull requests, as the issues API returns them.
  10: { state: 'closed', state_reason: null, title: 'Fix login', html_url: 'https://github.com/example/repo/pull/10', pull_request: { url: 'x', merged_at: '2026-11-01T10:00:00Z' } },
  11: { state: 'closed', state_reason: null, title: 'Try a fix', html_url: 'https://github.com/example/repo/pull/11', pull_request: { url: 'x', merged_at: null } },
  12: { state: 'open', state_reason: null, title: 'Draft fix', html_url: 'https://github.com/example/repo/pull/12', pull_request: { url: 'x', merged_at: null } },
};

async function mockGitHub(t) {
  const server = await startMock((req) => {
    const m = req.path.match(/^\/repos\/example\/repo\/issues\/(\d+)$/);
    if (req.path.startsWith('/repos/example/private/')) return { status: 404, json: { message: 'Not Found' } };
    if (req.path.startsWith('/repos/example/limited/')) {
      return { status: 403, headers: { 'x-ratelimit-remaining': '0' }, json: { message: 'API rate limit exceeded' } };
    }
    if (req.headers.authorization === 'Bearer bad') return { status: 401, json: { message: 'Bad credentials' } };
    if (!m || !ISSUES[m[1]]) return { status: 404, json: { message: 'Not Found' } };
    return { status: 200, json: { number: Number(m[1]), ...ISSUES[m[1]] } };
  });
  t.after(() => server.close());
  return server;
}

const ctx = { request: (url, init) => request(url, { ...init, timeout: 2000 }) };

test('closed issues are done, with completed and not_planned told apart', async (t) => {
  const server = await mockGitHub(t);
  const p = github.create({ GITHUB_API_URL: server.url, GITHUB_TOKEN: 'gh-token' });
  const fixed = await p.lookup({ repo: 'example/repo', number: 1 }, ctx);
  assert.deepEqual(fixed, { status: 'closed', stateReason: 'completed', title: 'Fixed bug', url: 'https://github.com/example/repo/issues/1' });
  assert.deepEqual(p.judge(fixed), { done: true, notFixed: false, resolution: 'completed' });
  const dropped = p.judge(await p.lookup({ repo: 'example/repo', number: 2 }, ctx));
  assert.deepEqual(dropped, { done: false, notFixed: true, resolution: 'not_planned' });
  const open = p.judge(await p.lookup({ repo: 'example/repo', number: 3 }, ctx));
  assert.equal(open.done, false);
  assert.equal(open.notFixed, false);
  assert.equal(p.judge({ status: 'closed', stateReason: 'duplicate' }).notFixed, true);
  assert.deepEqual(p.judge({ status: 'closed' }), { done: true, notFixed: false, resolution: 'closed' });
  assert.equal(server.requests[0].path, '/repos/example/repo/issues/1');
  assert.equal(server.requests[0].headers.authorization, 'Bearer gh-token');
  assert.equal(server.requests[0].headers['x-github-api-version'], '2022-11-28');
  assert.ok(server.requests[0].headers['user-agent']);
});

test('works without a token, for public repositories', async (t) => {
  const server = await mockGitHub(t);
  const p = github.create({ GITHUB_API_URL: server.url });
  assert.equal((await p.lookup({ repo: 'example/repo', number: 3 }, ctx)).status, 'open');
  assert.equal(server.requests[0].headers.authorization, undefined);
});

test('not found, no access, rate limits and a missing repository', async (t) => {
  const server = await mockGitHub(t);
  const p = github.create({ GITHUB_API_URL: server.url });
  await assert.rejects(p.lookup({ repo: 'example/repo', number: 99 }, ctx), { kind: 'not_found' });
  await assert.rejects(p.lookup({ repo: 'example/private', number: 1 }, ctx), { kind: 'not_found' });
  await assert.rejects(p.lookup({ repo: 'example/limited', number: 1 }, ctx), (err) => err.kind === 'http' && err.status === 429);
  await assert.rejects(github.create({ GITHUB_API_URL: server.url, GITHUB_TOKEN: 'bad' }).lookup({ repo: 'example/repo', number: 1 }, ctx), { kind: 'no_access' });
  await assert.rejects(p.lookup({ repo: undefined, number: 5 }, ctx), (err) => err.kind === 'invalid' && /owner\/repo#5/.test(err.message));
  assert.equal(server.requests.length, 4);
});

test('a pull request is done when merged; closed unmerged needs a decision', async (t) => {
  const server = await mockGitHub(t);
  const { lookupAll, createProviders } = require('../lib/lookup');
  const { extractRefs } = require('../lib/keys');
  const providers = createProviders({ GITHUB_API_URL: server.url });
  const refs = extractRefs('https://github.com/example/repo/pull/10 https://github.com/example/repo/pull/11 https://github.com/example/repo/pull/12');
  assert.equal(refs.length, 3);
  const results = await lookupAll(refs, { providers });
  const pick = (n) => {
    const r = results.get(`github:example/repo#${n}`);
    return { status: r.status, done: r.done, notFixed: r.notFixed, resolution: r.resolution };
  };
  assert.deepEqual(pick(10), { status: 'closed', done: true, notFixed: false, resolution: 'merged' });
  assert.deepEqual(pick(11), { status: 'closed', done: false, notFixed: true, resolution: 'closed-unmerged' });
  assert.deepEqual(pick(12), { status: 'open', done: false, notFixed: false, resolution: undefined });
  // The pull request path is looked up through the issues API.
  assert.deepEqual(server.requests.map((r) => r.path).sort(), ['/repos/example/repo/issues/10', '/repos/example/repo/issues/11', '/repos/example/repo/issues/12']);

  const { classify } = require('../lib/classify');
  const { resolveOptions } = require('../lib/options');
  const tests = [10, 11, 12].map((n) => ({ file: 'a.spec.ts', line: n, title: `t${n}`, kind: 'skip', refs: [`github:example/repo#${n}`] }));
  assert.deepEqual(classify(tests, results, resolveOptions({ cacheTtl: 0 }, {})).tests.map((x) => x.bucket), ['stale', 'resolved_not_fixed', 'blocked']);
});

test('GitHub Enterprise: refs carry their host, and one on the other host is marked, not sent', async (t) => {
  const server = await mockGitHub(t);
  const { lookupAll, createProviders } = require('../lib/lookup');
  const { extractRefs, refId } = require('../lib/keys');
  const { resolveOptions } = require('../lib/options');
  const env = { GITHUB_API_URL: server.url, GITHUB_SERVER_URL: 'https://ghe.example.com' };
  const config = resolveOptions({ cacheTtl: 0 }, env);
  assert.equal(config.keys.githubHost, 'ghe.example.com');
  const refs = extractRefs('example/repo#1 https://ghe.example.com/example/repo/issues/3 https://github.com/example/repo/issues/2', config.keys);
  assert.deepEqual(refs.map(refId), ['github:ghe.example.com/example/repo#3', 'github:example/repo#2', 'github:ghe.example.com/example/repo#1']);
  const results = await lookupAll(refs, { providers: createProviders(env, config) });
  assert.equal(results.get('github:ghe.example.com/example/repo#1').status, 'closed');
  const other = results.get('github:example/repo#2');
  assert.equal(other.error.kind, 'other_host');
  assert.match(other.error.message, /on github\.com, but the GitHub API in use answers for ghe\.example\.com/);
  assert.equal(other.url, 'https://github.com/example/repo/issues/2');
  assert.equal(server.requests.length, 2, 'the github.com reference was not sent to the Enterprise API');
});

test('the fallback link uses the reference host, not github.com', async (t) => {
  const server = await startMock(() => ({ status: 200, json: { state: 'open', title: 'no html_url' } }));
  t.after(() => server.close());
  const p = github.create({ GITHUB_API_URL: server.url }, { githubHost: 'ghe.example.com' });
  const raw = await p.lookup({ repo: 'team/app', number: 4, host: 'ghe.example.com' }, ctx);
  assert.equal(raw.url, 'https://ghe.example.com/team/app/issues/4');
  assert.equal(github.create({}).urlFor({ repo: 'a/b', number: 1 }), 'https://github.com/a/b/issues/1');
  const { resolveOptions } = require('../lib/options');
  assert.equal(resolveOptions({ cacheTtl: 0 }, { GITHUB_SERVER_URL: 'https://github.com' }).keys.githubHost, undefined);
});

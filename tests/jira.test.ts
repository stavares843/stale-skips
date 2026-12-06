import test = require('node:test');
import assert = require('node:assert/strict');
import jira = require('../dist/lib/providers/jira');
import { request } from '../dist/lib/http';
import type { RequestOptions } from '../dist/lib/http';
import { startMock } from './helpers/mock-server';

const ISSUES: Record<string, any> = {
  'PROJ-1': { status: { name: 'Done', statusCategory: { key: 'done' } }, resolution: { name: "Won't Do" }, summary: 'Login fails' },
  'PROJ-2': { status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } }, resolution: null, summary: 'Cart' },
  'PROJ-3': { status: { name: 'Shipped', statusCategory: { key: 'done' } }, resolution: null, summary: 'Search' },
};

async function mockJira(t: test.TestContext) {
  const server = await startMock((req) => {
    const m = req.path.match(/^\/rest\/api\/(2|3)\/issue\/([^/]+)$/);
    if (!m) return { status: 404, json: {} };
    if (req.headers.authorization === 'Bearer bad') return { status: 401, json: {} };
    const key = decodeURIComponent(m[2]);
    if (key === 'PROJ-403') return { status: 403, json: { errorMessages: ['no permission'] } };
    const fields = ISSUES[key];
    if (!fields) return { status: 404, json: { errorMessages: ['Issue does not exist or you do not have permission to see it.'] } };
    return { status: 200, json: { key, fields } };
  });
  t.after(() => server.close());
  return server;
}

const ctx = { request: (url: string, init?: RequestOptions) => request(url, { ...init, timeout: 2000 }) };

test('not configured without a base URL or credentials', () => {
  assert.equal(jira.create({}).configured, false);
  assert.match(jira.create({ JIRA_BASE_URL: 'https://example.atlassian.net' }).missing!, /JIRA_EMAIL/);
  assert.match(jira.create({ JIRA_BASE_URL: 'https://me:pw@example.atlassian.net', JIRA_PAT: 'x' }).missing!, /must not contain a user name/);
  assert.equal(jira.create({ JIRA_BASE_URL: 'https://example.atlassian.net/', JIRA_PAT: 'x' }).configured, true);
});

test('credentials never go over plain http:// to another machine', () => {
  for (const url of ['http://jira.example.com', 'http://10.0.0.5:8080', 'http://localhost.example.com']) {
    const p = jira.create({ JIRA_BASE_URL: url, JIRA_PAT: 'x' });
    assert.equal(p.configured, false, url);
    assert.match(p.missing!, /must use https:\/\/: credentials are not sent over http:\/\/ to another machine/);
    assert.ok(!p.missing!.includes(url), 'the value is never repeated');
  }
  for (const url of ['http://localhost:8080', 'http://127.0.0.1:9', 'http://[::1]:8080', 'http://jira.localhost', 'https://jira.example.com']) {
    assert.equal(jira.create({ JIRA_BASE_URL: url, JIRA_PAT: 'x' }).configured, true, url);
  }
  assert.match(jira.create({ JIRA_BASE_URL: 'ftp://jira.example.com', JIRA_PAT: 'x' }).missing!, /must start with https:\/\/, or http:\/\/ for a server on this machine/);
});

test('Cloud: Basic auth, v2 by default, done from the status category', async (t) => {
  const server = await mockJira(t);
  const p = jira.create({ JIRA_BASE_URL: `${server.url}/`, JIRA_EMAIL: 'qa@example.com', JIRA_API_TOKEN: 'tok-123' });
  const r = await p.lookup!({ key: 'PROJ-1' }, ctx);
  assert.deepEqual(r, { status: 'Done', category: 'done', resolution: "Won't Do", title: 'Login fails', url: `${server.url}/browse/PROJ-1` });
  assert.deepEqual(p.judge!(r), { done: false, notFixed: true, resolution: "Won't Do" }, "Won't Do is closed without a fix");
  assert.equal(server.requests[0].path, '/rest/api/2/issue/PROJ-1');
  assert.equal(server.requests[0].query.get('fields'), 'status,resolution,summary');
  assert.equal(server.requests[0].headers.authorization, `Basic ${Buffer.from('qa@example.com:tok-123').toString('base64')}`);

  const open = await p.lookup!({ key: 'PROJ-2' }, ctx);
  assert.equal(p.judge!(open).done, false);
  assert.equal(open.status, 'In Progress');
  // A status of any name in the done category counts.
  assert.deepEqual(p.judge!(await p.lookup!({ key: 'PROJ-3' }, ctx)), { done: true, notFixed: false, resolution: undefined });
});

test('Data Center: Bearer PAT, and REST v3 when asked', async (t) => {
  const server = await mockJira(t);
  const p = jira.create({ JIRA_BASE_URL: server.url, JIRA_PAT: 'pat-456' }, { jiraApiVersion: 3 });
  await p.lookup!({ key: 'PROJ-2' }, ctx);
  assert.equal(server.requests[0].path, '/rest/api/3/issue/PROJ-2');
  assert.equal(server.requests[0].headers.authorization, 'Bearer pat-456');
  assert.throws(() => jira.create({ JIRA_BASE_URL: server.url, JIRA_PAT: 'x' }, { jiraApiVersion: 4 }), /2 or 3/);
});

test('doneStatuses replaces the status category', async (t) => {
  const server = await mockJira(t);
  const p = jira.create({ JIRA_BASE_URL: server.url, JIRA_PAT: 'pat' });
  const doneStatuses = new Set(['in progress']);
  assert.equal(p.judge!(await p.lookup!({ key: 'PROJ-2' }, ctx), { doneStatuses }).done, true);
  assert.equal(p.judge!(await p.lookup!({ key: 'PROJ-1' }, ctx), { doneStatuses }).done, false);
});

test('not found and no access are told apart', async (t) => {
  const server = await mockJira(t);
  const p = jira.create({ JIRA_BASE_URL: server.url, JIRA_PAT: 'pat' });
  await assert.rejects(p.lookup!({ key: 'PROJ-404' }, ctx), (err) => err.kind === 'not_found' && /does not exist/.test(err.message));
  await assert.rejects(p.lookup!({ key: 'PROJ-403' }, ctx), { kind: 'no_access' });
  const bad = jira.create({ JIRA_BASE_URL: server.url, JIRA_PAT: 'bad' });
  await assert.rejects(bad.lookup!({ key: 'PROJ-1' }, ctx), { kind: 'no_access' });
});

test('resolutions: the not-fixed list is configurable, and an open issue has none', () => {
  const { judge } = jira;
  const done = (resolution?: string) => ({ status: 'Done', category: 'done', resolution });
  for (const r of ["Won't Do", "won't fix", 'Duplicate', 'Cannot Reproduce', 'Incomplete', 'Declined', 'Rejected', 'Obsolete']) {
    assert.equal(judge(done(r)).notFixed, true, r);
  }
  assert.deepEqual(judge(done('Fixed')), { done: true, notFixed: false, resolution: 'Fixed' });
  const custom = { notFixedResolutions: new Set(['abandoned']) };
  assert.equal(judge(done('Abandoned'), custom).notFixed, true);
  assert.equal(judge(done("Won't Do"), custom).done, true, 'the list replaces the defaults');
  // A reopened issue can keep an old resolution; it is not reported while open.
  assert.deepEqual(judge({ status: 'Reopened', category: 'indeterminate', resolution: 'Fixed' }), { done: false, notFixed: false, resolution: undefined });
});

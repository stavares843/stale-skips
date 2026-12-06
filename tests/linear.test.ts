import test = require('node:test');
import assert = require('node:assert/strict');
import linear = require('../dist/lib/providers/linear');
import { request } from '../dist/lib/http';
import type { RequestOptions } from '../dist/lib/http';
import { startMock } from './helpers/mock-server';

const ISSUES: Record<string, any> = {
  'ENG-1': { identifier: 'ENG-1', title: 'Login', url: 'https://linear.app/example/issue/ENG-1/login', state: { name: 'Done', type: 'completed' } },
  'ENG-2': { identifier: 'ENG-2', title: 'Cart', url: 'https://linear.app/example/issue/ENG-2/cart', state: { name: 'In Review', type: 'started' } },
  'ENG-3': { identifier: 'ENG-3', title: 'Old', url: 'https://linear.app/example/issue/ENG-3/old', state: { name: 'Canceled', type: 'canceled' } },
};

async function mockLinear(t: test.TestContext) {
  const server = await startMock((req) => {
    if (req.path !== '/graphql' || req.method !== 'POST') return { status: 404, json: {} };
    if (req.headers.authorization === 'bad') {
      return { status: 400, json: { errors: [{ message: 'Authentication required, not authenticated', extensions: { type: 'authentication error' } }] } };
    }
    const { variables } = JSON.parse(req.body);
    const issue = ISSUES[variables.id];
    if (!issue) return { status: 200, json: { data: null, errors: [{ message: 'Entity not found: Issue', extensions: { type: 'invalid input' } }] } };
    return { status: 200, json: { data: { issue } } };
  });
  t.after(() => server.close());
  return server;
}

const ctx = { request: (url: string, init?: RequestOptions) => request(url, { ...init, timeout: 2000 }) };

test('not configured without LINEAR_API_KEY', () => {
  assert.equal(linear.create({}).configured, false);
  assert.equal(linear.create({}).missing!, 'set LINEAR_API_KEY');
});

test('sends the key and the identifier, reads the state type', async (t) => {
  const server = await mockLinear(t);
  const p = linear.create({ LINEAR_API_KEY: 'lin-key', LINEAR_API_URL: `${server.url}/graphql` });
  const done = await p.lookup!({ key: 'ENG-1' }, ctx);
  assert.deepEqual(done, { status: 'Done', type: 'completed', title: 'Login', url: 'https://linear.app/example/issue/ENG-1/login' });
  assert.deepEqual(p.judge!(done), { done: true, notFixed: false, resolution: 'completed' });
  assert.equal(server.requests[0].headers.authorization, 'lin-key');
  const body = JSON.parse(server.requests[0].body);
  assert.deepEqual(body.variables, { id: 'ENG-1' });
  assert.match(body.query, /state \{ name type \}/);

  const open = p.judge!(await p.lookup!({ key: 'ENG-2' }, ctx));
  assert.equal(open.done, false);
  assert.equal(open.resolution, undefined);
  const canceled = p.judge!(await p.lookup!({ key: 'ENG-3' }, ctx));
  assert.deepEqual(canceled, { done: false, notFixed: true, resolution: 'canceled' }, 'canceled is closed without a fix');
});

test('doneStatuses replaces the state type', async (t) => {
  const server = await mockLinear(t);
  const p = linear.create({ LINEAR_API_KEY: 'k', LINEAR_API_URL: `${server.url}/graphql` });
  const doneStatuses = new Set(['in review']);
  assert.equal(p.judge!(await p.lookup!({ key: 'ENG-2' }, ctx), { doneStatuses }).done, true);
  assert.equal(p.judge!(await p.lookup!({ key: 'ENG-3' }, ctx), { doneStatuses }).done, false);
});

test('not found and no access are told apart', async (t) => {
  const server = await mockLinear(t);
  const p = linear.create({ LINEAR_API_KEY: 'k', LINEAR_API_URL: `${server.url}/graphql` });
  await assert.rejects(p.lookup!({ key: 'ENG-404' }, ctx), (err) => err.kind === 'not_found' && /Entity not found/.test(err.message));
  const bad = linear.create({ LINEAR_API_KEY: 'bad', LINEAR_API_URL: `${server.url}/graphql` });
  await assert.rejects(bad.lookup!({ key: 'ENG-1' }, ctx), { kind: 'no_access' });
});

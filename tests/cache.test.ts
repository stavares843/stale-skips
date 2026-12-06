import test = require('node:test');
import assert = require('node:assert/strict');
import { tmpDir } from './helpers/tmp';
import type { IssueRef } from '../dist/lib/types';
import fs = require('node:fs');
import path = require('node:path');
import { Cache, defaultCacheFile } from '../dist/lib/cache';
import { lookupAll, createProviders } from '../dist/lib/lookup';
import { mockJira, jiraFields } from './helpers/mock-server';
import linear = require('../dist/lib/providers/linear');

function tmpFile(t: test.TestContext) {
  const dir = tmpDir(t, 'cache');
  return path.join(dir, 'nested', 'issues.json');
}

test('stores, reads back and expires entries', (t) => {
  const file = tmpFile(t);
  let now = 1_000_000;
  const a = new Cache({ file, ttl: 60_000, now: () => now });
  a.set('https://example.atlassian.net', 'jira:PROJ-1', { status: 'Done', done: true });
  assert.equal(a.save(), undefined);
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');

  const b = new Cache({ file, ttl: 60_000, now: () => now });
  assert.deepEqual(b.get('https://example.atlassian.net', 'jira:PROJ-1'), { status: 'Done', done: true });
  assert.equal(b.get('https://other.atlassian.net', 'jira:PROJ-1'), undefined, 'keyed by site');
  now += 60_001;
  assert.equal(b.get('https://example.atlassian.net', 'jira:PROJ-1'), undefined, 'expired');
});

test('ttl 0 turns it off; a corrupt file is treated as empty', (t) => {
  const file = tmpFile(t);
  const off = new Cache({ file, ttl: 0 });
  off.set('x', 'y', { done: true });
  off.save();
  assert.equal(fs.existsSync(file), false);

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{not json');
  const c = new Cache({ file, ttl: 1000 });
  assert.equal(c.get('x', 'y'), undefined);
  assert.match(c.problem, /cache file ignored/);
});

test('the default location is never inside the project tree', () => {
  const file = defaultCacheFile(path.join(__dirname, '..'));
  assert.match(file, /node_modules[\\/]\.cache[\\/]stale-skips/);
});

test('a rerun is answered from the cache; errors are not cached', async (t) => {
  const server = await mockJira(t, { 'PROJ-1': jiraFields('Done', 'done') });
  const file = tmpFile(t);
  const providers = createProviders({ JIRA_BASE_URL: server.url, JIRA_PAT: 'pat' });
  const refs: IssueRef[] = [{ provider: 'jira', key: 'PROJ-1' }, { provider: 'jira', key: 'PROJ-2' }];

  const first = new Cache({ file, ttl: 60_000 });
  const r1 = await lookupAll(refs, { providers, cache: first });
  first.save();
  assert.equal(r1.get('jira:PROJ-1')!.cached, false);
  assert.equal(server.requests.length, 2);

  const second = new Cache({ file, ttl: 60_000 });
  const r2 = await lookupAll(refs, { providers, cache: second });
  assert.equal(r2.get('jira:PROJ-1')!.cached, true);
  assert.equal(r2.get('jira:PROJ-1')!.done, true);
  assert.equal(r2.get('jira:PROJ-2')!.error!.kind, 'not_found');
  assert.equal(server.requests.length, 3, 'only the failed lookup is asked again');
  assert.ok(!fs.readFileSync(file, 'utf8').includes('pat'), 'no credentials in the cache');
});

test('the cache keeps the raw answer, so a new doneStatuses applies to cached issues', async (t) => {
  const server = await mockJira(t, { 'PROJ-1': { ...jiraFields('Shipped', 'indeterminate', 's'), resolution: { name: 'Duplicate' } } });
  const file = tmpFile(t);
  const providers = createProviders({ JIRA_BASE_URL: server.url, JIRA_PAT: 'pat' });
  const refs: IssueRef[] = [{ provider: 'jira', key: 'PROJ-1' }];

  const first = new Cache({ file, ttl: 60_000 });
  const r1 = await lookupAll(refs, { providers, cache: first });
  first.save();
  assert.equal(r1.get('jira:PROJ-1')!.done, false);

  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  const entry = (Object.values(stored.entries)[0] as { result: object }).result;
  assert.deepEqual(entry, { status: 'Shipped', category: 'indeterminate', resolution: 'Duplicate', title: 's', url: `${server.url}/browse/PROJ-1` });
  assert.equal('done' in entry, false, 'done is never cached');

  const second = new Cache({ file, ttl: 60_000 });
  const r2 = await lookupAll(refs, { providers, cache: second, doneStatuses: { jira: new Set(['shipped']) } });
  assert.equal(r2.get('jira:PROJ-1')!.cached, true);
  assert.equal(r2.get('jira:PROJ-1')!.notFixed, true, 'Duplicate is not a fix');
  const r3 = await lookupAll(refs, { providers, cache: second, doneStatuses: { jira: new Set(['shipped']) }, notFixedResolutions: new Set(['nothing']) });
  assert.equal(r3.get('jira:PROJ-1')!.done, true);
  assert.equal(server.requests.length, 1, 'both later runs came from the cache');
});

test('a cache file of the old format is ignored', (t) => {
  const file = tmpFile(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, entries: { 'x|jira:PROJ-1': { at: Date.now(), result: { status: 'Done', done: true } } } }));
  assert.equal(new Cache({ file, ttl: 60_000 }).get('x', 'jira:PROJ-1'), undefined);
});

test('the cache folder is created private, and refused when it is not ours', (t) => {
  const file = tmpFile(t);
  const c = new Cache({ file, ttl: 60_000 });
  c.set('x', 'y', { status: 'Done' });
  assert.equal(c.save(), undefined);
  assert.equal((fs.statSync(path.dirname(file)).mode & 0o777).toString(8), '700');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['issues.json'], 'no temp file left behind');

  // Another user's folder: neither read nor written.
  const foreign = new Cache({ file, ttl: 60_000, uid: () => -1 });
  assert.equal(foreign.get('x', 'y'), undefined);
  assert.match(foreign.problem, /is not owned by the current user/);
  foreign.set('x', 'z', { status: 'Open' });
  assert.match(foreign.save(), /is not owned by the current user/);

  // A link in place of the folder is refused too.
  const real = path.join(path.dirname(path.dirname(file)), 'real');
  fs.mkdirSync(real);
  const linked = path.join(path.dirname(path.dirname(file)), 'linked');
  fs.symlinkSync(real, linked);
  const viaLink = new Cache({ file: path.join(linked, 'issues.json'), ttl: 60_000 });
  viaLink.set('x', 'y', { status: 'Done' });
  assert.match(viaLink.save(), /is not a folder/);
  assert.deepEqual(fs.readdirSync(real), []);
});

test('Linear cache identity: one per API key, without the key in it', () => {
  const a = linear.create({ LINEAR_API_KEY: 'lin-key-workspace-a' }).identity!;
  const b = linear.create({ LINEAR_API_KEY: 'lin-key-workspace-b' }).identity;
  assert.notEqual(a, b);
  assert.ok(a.startsWith('https://api.linear.app/graphql#'));
  assert.ok(!a.includes('workspace-a'));
});

test('an entry from the future is not trusted, and expired entries are dropped on save', (t) => {
  const file = tmpFile(t);
  let now = 1_000_000;
  const a = new Cache({ file, ttl: 60_000, now: () => now });
  a.set('s', 'old', { status: 'Done' });
  now += 60_001;
  a.set('s', 'new', { status: 'Open' });
  assert.equal(a.save(), undefined);
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(stored.entries), ['s|new']);

  const past = new Cache({ file, ttl: 60_000, now: () => now - 1000 });
  assert.equal(past.get('s', 'new'), undefined, 'written after "now": a clock went backwards');
});

test('an entry that is not shaped like a provider answer is not returned', (t) => {
  const file = tmpFile(t);
  const c = new Cache({ file, ttl: 60_000 });
  c.set('s', 'no-status', { done: true });
  c.set('s', 'not-object', 'Done');
  c.set('s', 'ok', { status: 'Open' });
  assert.equal(c.get('s', 'no-status'), undefined);
  assert.equal(c.get('s', 'not-object'), undefined);
  assert.deepEqual(c.get('s', 'ok'), { status: 'Open' });
});

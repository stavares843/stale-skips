'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classify } = require('../lib/classify');
const { resolveOptions } = require('../lib/options');

const issues = new Map([
  ['jira:PROJ-1', { id: 'jira:PROJ-1', found: true, done: true, status: 'Done' }],
  ['jira:PROJ-2', { id: 'jira:PROJ-2', found: true, done: false, status: 'In Progress' }],
  ['jira:PROJ-3', { id: 'jira:PROJ-3', found: false, error: { kind: 'not_found', message: 'nope' } }],
  ['github:example/repo#4', { id: 'github:example/repo#4', found: true, done: false, notFixed: true, status: 'closed', resolution: 'not_planned' }],
]);

const t = (refs, extra = {}) => ({ file: 'tests/a.spec.ts', line: 1, title: 'x', kind: 'skip', refs, ...extra });
const cfg = (options = {}) => resolveOptions({ cacheTtl: 0, ...options }, {});

test('buckets', () => {
  const { tests, counts } = classify([
    t(['jira:PROJ-1']),
    t(['jira:PROJ-1', 'github:example/repo#4']),
    t(['jira:PROJ-2']),
    t(['jira:PROJ-1', 'jira:PROJ-2']),
    t(['jira:PROJ-3']),
    t(['jira:PROJ-1', 'jira:PROJ-3']),
    t(['jira:PROJ-2', 'jira:PROJ-3']),
    t([]),
  ], issues, cfg());
  assert.deepEqual(tests.map((x) => x.bucket), ['stale', 'resolved_not_fixed', 'blocked', 'blocked', 'unknown', 'unknown', 'blocked', 'untracked']);
  assert.deepEqual(counts, { total: 8, stale: 1, resolved_not_fixed: 1, blocked: 3, untracked: 1, unknown: 2, allowedUntracked: 0 });
});

test('failOn defaults to nothing', () => {
  assert.deepEqual(classify([t(['jira:PROJ-1']), t([]), t(['jira:PROJ-3'])], issues, cfg()).failures, []);
});

test('failOn stale, untracked and unknown', () => {
  const tests = [t(['jira:PROJ-1']), t([]), t(['jira:PROJ-3'])];
  const { failures } = classify(tests, issues, cfg({ failOn: ['stale', 'untracked', 'unknown'] }));
  assert.deepEqual(failures, ['1 stale skip: the blocking issue is resolved', '1 untracked skip', '1 skip whose issue could not be checked']);
  assert.deepEqual(classify(tests, issues, cfg({ failOn: 'stale' })).failures.length, 1);
});

test('allowUntracked as a count', () => {
  const tests = [t([]), t([]), t([])];
  assert.deepEqual(classify(tests, issues, cfg({ failOn: ['untracked'], allowUntracked: 3 })).failures, []);
  assert.deepEqual(classify(tests, issues, cfg({ failOn: ['untracked'], allowUntracked: 2 })).failures, ['3 untracked skips, more than the 2 allowed']);
});

test('allowUntracked as globs over the file path', () => {
  const tests = [t([], { file: 'tests/mobile/menu.spec.ts' }), t([], { file: 'tests/legacy/old.spec.ts' }), t([], { file: 'tests/cart.spec.ts' })];
  const r = classify(tests, issues, cfg({ failOn: ['untracked'], allowUntracked: ['tests/mobile/**', '**/legacy/*.spec.ts'] }));
  assert.deepEqual(r.tests.map((x) => Boolean(x.allowed)), [true, true, false]);
  assert.equal(r.counts.allowedUntracked, 2);
  assert.deepEqual(r.failures, ['1 untracked skip']);
});

test('failOnLookupError fails on any lookup that did not give a status', () => {
  const r = classify([t(['jira:PROJ-2', 'jira:PROJ-3'])], issues, cfg({ failOnLookupError: true }));
  assert.equal(r.tests[0].bucket, 'blocked');
  assert.deepEqual(r.failures, ['1 issue lookup failed']);
});

test('options are checked up front', () => {
  assert.throws(() => cfg({ failOn: ['stal'] }), /failOn must be a list of 'stale', 'resolved_not_fixed', 'untracked', 'unknown'/);
  assert.throws(() => cfg({ notFixedResolutions: "Won't Do" }), /notFixedResolutions must be an array/);
  assert.throws(() => cfg({ failsOn: ['stale'] }), /unknown option: failsOn/);
  assert.throws(() => cfg({ allowUntracked: -1 }), /allowUntracked/);
  assert.throws(() => cfg({ timeout: 0 }), /timeout must be a positive/);
  assert.throws(() => cfg({ apiToken: 'x' }), /must not be passed as an option/);
  assert.throws(() => cfg({ githubToken: 'x' }), /must not be passed as an option/);
  assert.throws(() => cfg({ jiraApiVersion: 1 }), /2 or 3/);
  assert.equal(resolveOptions({}, { GITHUB_REPOSITORY: 'example/repo' }).githubRepo, 'example/repo');
});

test('resolved_not_fixed: reported, but failOn stale does not count it', () => {
  const tests = [t(['github:example/repo#4']), t(['jira:PROJ-1', 'github:example/repo#4']), t(['github:example/repo#4', 'jira:PROJ-2'])];
  const r = classify(tests, issues, cfg({ failOn: ['stale'] }));
  assert.deepEqual(r.tests.map((x) => x.bucket), ['resolved_not_fixed', 'resolved_not_fixed', 'blocked']);
  assert.deepEqual(r.failures, []);
  const strict = classify(tests, issues, cfg({ failOn: ['stale', 'resolved_not_fixed'] }));
  assert.deepEqual(strict.failures, ['2 skips whose blocking issue was closed without a fix: needs a decision']);
  const unknownFirst = classify([t(['github:example/repo#4', 'jira:PROJ-3'])], issues, cfg());
  assert.equal(unknownFirst.tests[0].bucket, 'unknown', 'an unchecked issue might still be open');
});

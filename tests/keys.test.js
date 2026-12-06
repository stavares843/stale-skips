'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { extractRefs, refsFromTag, refId, refLabel } = require('../lib/keys');

const ids = (text, opts) => extractRefs(text, opts).map(refId);

test('finds Jira and Linear style keys in prose', () => {
  assert.deepEqual(ids('blocked by PROJ-123 until the fix ships'), ['key:PROJ-123']);
  assert.deepEqual(ids('PROJ-1, ENG-42 and [WEB-7] (APP_2-9)'), ['key:PROJ-1', 'key:ENG-42', 'key:WEB-7', 'key:APP_2-9']);
  assert.deepEqual(ids('see PROJ-123.'), ['key:PROJ-123']);
  assert.deepEqual(ids('PROJ-123 PROJ-123 again'), ['key:PROJ-123']);
});

test('does not read standards, encodings, hashes or dates as keys', () => {
  const prose = 'dates are ISO-8601, text is UTF-8 or UTF-16, digests are SHA-256 and SHA-1, '
    + 'MD-5 too; released 2024-01-15 (2024-01-15T10:00:00Z), see RFC-7231, CVE-2024-12345, '
    + 'ES-2015, IEEE-754, AES-256, HTTP-2, IPV-6, Q3-2025, FY-2026, COVID-19, PEP-8, WCAG-2';
  assert.deepEqual(ids(prose), []);
});

test('does not read lowercase words, versions or parts of longer tokens as keys', () => {
  assert.deepEqual(ids('proj-123 v1.2-3 node-20 x-1 A-1'), []);
  assert.deepEqual(ids('ABC-2024-01-15 build/PROJ-9 PROJ-12.5 PROJ-12:3'), []);
  assert.deepEqual(ids('MYPROJ-12abc'), []);
});

test('projects is an allow-list, and accepts a prefix that is otherwise ignored', () => {
  assert.deepEqual(ids('PROJ-1 OTHER-2', { projects: ['PROJ'] }), ['key:PROJ-1']);
  assert.deepEqual(ids('ISO-9 tracks the ISO work', { projects: ['ISO'] }), ['key:ISO-9']);
  assert.deepEqual(ids('TICKET-1 PROJ-2', { ignorePrefixes: ['TICKET'] }), ['key:PROJ-2']);
  assert.throws(() => extractRefs('x', { projects: 'PROJ' }), /projects must be an array/);
});

test('reads Jira, Linear and GitHub URLs, and nothing else from URLs', () => {
  const text = 'https://example.atlassian.net/browse/PROJ-5, '
    + 'https://linear.app/example/issue/ENG-9/fix-login and '
    + 'https://github.com/example/repo/issues/12. Also '
    + 'https://example.atlassian.net/jira/software/projects/PROJ/boards/1?selectedIssue=PROJ-6 '
    + 'but not https://example.com/docs/ISO-8601 or https://example.com/OTHER-3';
  assert.deepEqual(ids(text), ['jira:PROJ-5', 'linear:ENG-9', 'github:example/repo#12', 'jira:PROJ-6']);
});

test('reads owner/repo#123, #123 and GH-123', () => {
  assert.deepEqual(ids('example/repo#45 and #7', { githubRepo: 'example/app' }), ['github:example/repo#45', 'github:example/app#7']);
  assert.deepEqual(ids('GH-8'), ['github:?#8']);
  assert.deepEqual(ids('&#123; color #fff #12abc issue#5 path/#6'), []);
  const [ref] = extractRefs('(#9)');
  assert.equal(refLabel(ref), '#9');
});

test('GitHub Enterprise issue URLs are read when githubHost is set', () => {
  assert.deepEqual(ids('https://github.example.com/team/app/issues/3'), []);
  assert.deepEqual(ids('https://github.example.com/team/app/issues/3', { githubHost: 'github.example.com' }), ['github:team/app#3']);
});

test('tags', () => {
  assert.deepEqual(refsFromTag('@PROJ-123').map(refId), ['key:PROJ-123']);
  assert.deepEqual(refsFromTag('@smoke').map(refId), []);
  assert.deepEqual(refsFromTag('@example/repo#3').map(refId), ['github:example/repo#3']);
});

test('nothing in, nothing out', () => {
  assert.deepEqual(extractRefs(undefined), []);
  assert.deepEqual(extractRefs(''), []);
});

import test = require('node:test');
import assert = require('node:assert/strict');
import { extractRefs, refsFromTag, refId, refLabel } from '../dist/lib/keys';
import { resolveOptions } from '../dist/lib/options';

const ids = (text: string, opts?: Parameters<typeof extractRefs>[1]) => extractRefs(text, opts).map(refId);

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
  // @ts-expect-error a string where a list belongs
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
  const [ref] = extractRefs('(see #9)');
  assert.equal(refLabel(ref), '#9');
});

test('a bare #N needs a context word, or githubRepo passed explicitly', () => {
  for (const prose of ['step #1 then step #2', 'shard #2 of 3', 'color #333', 'background #000000', 'take #5', '(#9)']) {
    assert.deepEqual(ids(prose), [], prose);
    assert.deepEqual(ids(prose, { githubRepoFromEnv: 'example/env' }), [], `${prose}, with GITHUB_REPOSITORY only`);
  }
  const ctx = { githubRepoFromEnv: 'example/env' };
  assert.deepEqual(ids('issue #1, fixes #2, closes #3, blocked by #4, see #5, gh #6', ctx),
    ['github:example/env#1', 'github:example/env#2', 'github:example/env#3', 'github:example/env#4', 'github:example/env#5', 'github:example/env#6']);
  assert.deepEqual(ids('Fixed #7; Issue: #8; Blocked  by #9', ctx), ['github:example/env#7', 'github:example/env#8', 'github:example/env#9']);
  assert.deepEqual(ids('shard #2', { githubRepo: 'example/app' }), ['github:example/app#2']);
  assert.deepEqual(ids('step #1', { githubRepo: 'example/app', githubRepoFromEnv: 'example/env' }), ['github:example/app#1']);
});

test('#0 and numbers with a leading zero are never issues', () => {
  const opts = { githubRepo: 'example/app' };
  assert.deepEqual(ids('#0 #000000 #007 see #0 issue #0123', opts), []);
  assert.deepEqual(ids('example/repo#0 example/repo#01 GH-0 GH-012', opts), []);
  assert.deepEqual(ids('see #10', opts), ['github:example/app#10']);
});

test('an HTML entity is not an issue, even with bare numbers on', () => {
  assert.deepEqual(ids('&#123 and &#123; and path/#6 and x#7', { githubRepo: 'example/app' }), []);
});

test('a comment never gives a bare #N, only owner/repo#N, GH-N and URLs', () => {
  const opts = { githubRepo: 'example/app' };
  const fromComment = (text: string) => extractRefs(text, opts, { comment: true }).map(refId);
  assert.deepEqual(fromComment('step #4, see #5, issue #6, #7'), []);
  assert.deepEqual(fromComment('example/repo#8 and https://github.com/example/repo/issues/9 and GH-3'),
    ['github:example/repo#9', 'github:example/repo#8', 'github:example/app#3']);
});

test('browser, platform and test-kind prefixes are not keys unless listed in projects', () => {
  const prose = 'IE-11 IOS-17 E2E-3 K8S-1 WEBKIT-2 CHROME-120 FIREFOX-115 SAFARI-17 EDGE-120 ANDROID-14 WIN-10 MACOS-14';
  assert.deepEqual(ids(prose), []);
  assert.deepEqual(ids('EDGE-12 and IOS-3', { projects: ['EDGE'] }), ['key:EDGE-12']);
});

test('a Jira project called GH keeps GH-N as a Jira key, not a GitHub issue', () => {
  assert.deepEqual(ids('GH-8', { projects: ['GH'] }), ['key:GH-8']);
  assert.deepEqual(ids('GH-8 PROJ-1', { projects: ['PROJ'] }), ['github:?#8', 'key:PROJ-1']);
});

test('projects also filters Jira and Linear URLs, but never GitHub ones', () => {
  const urls = 'https://example.atlassian.net/browse/OTHER-1 https://linear.app/x/issue/OTHER-2/y https://github.com/example/repo/issues/3';
  assert.deepEqual(ids(urls, { projects: ['PROJ'] }), ['github:example/repo#3']);
});

test('GitHub pull request URLs are read as references', () => {
  assert.deepEqual(ids('https://github.com/example/repo/pull/14'), ['github:example/repo#14']);
});

test('GitHub Enterprise issue URLs are read when githubHost is set', () => {
  assert.deepEqual(ids('https://github.example.com/team/app/issues/3'), []);
  assert.deepEqual(ids('https://github.example.com/team/app/issues/3', { githubHost: 'github.example.com' }), ['github:github.example.com/team/app#3']);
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

test('resolveOptions: GITHUB_REPOSITORY is a default repository, not a licence for bare numbers', () => {
  const fromEnv = resolveOptions({ cacheTtl: 0 }, { GITHUB_REPOSITORY: 'example/env' });
  assert.equal(fromEnv.githubRepo, 'example/env');
  assert.deepEqual(ids('shard #2', fromEnv.keys), []);
  assert.deepEqual(ids('see #2', fromEnv.keys), ['github:example/env#2']);
  const explicit = resolveOptions({ cacheTtl: 0, githubRepo: 'example/app' }, { GITHUB_REPOSITORY: 'example/env' });
  assert.deepEqual(ids('shard #2', explicit.keys), ['github:example/app#2']);
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mask } = require('../lib/mask');
const { LookupError } = require('../lib/http');

test('masks every credential variable, and the Basic form of the Jira token', () => {
  const env = {
    JIRA_EMAIL: 'qa@example.com',
    JIRA_API_TOKEN: 'jira-secret-1',
    JIRA_PAT: 'pat-secret-2',
    LINEAR_API_KEY: 'linear-secret-3',
    GITHUB_TOKEN: 'gh-secret-4',
  };
  const basic = Buffer.from('qa@example.com:jira-secret-1').toString('base64');
  const out = mask(`a jira-secret-1 b pat-secret-2 c linear-secret-3 d gh-secret-4 e ${basic}`, env);
  assert.equal(out, 'a *** b *** c *** d *** e ***');
});

test('masks Authorization values, URL user info and known token shapes', () => {
  const env = {};
  assert.equal(mask('Authorization: Bearer abcdefgh12345', env), 'Authorization: Bearer ***');
  assert.equal(mask('Basic cWFAZXhhbXBsZS5jb206eA==', env), 'Basic ***');
  assert.equal(mask('https://user:pw@example.atlassian.net/x', env), 'https://***@example.atlassian.net/x');
  assert.equal(mask(`token ghp_${'a'.repeat(36)} and github_pat_${'b'.repeat(40)}`, env), 'token *** and ***');
  assert.equal(mask(`lin_api_${'c'.repeat(40)} ATATT${'d'.repeat(30)}`, env), '*** ***');
});

test('leaves ordinary text alone, and ignores very short values', () => {
  assert.equal(mask('PROJ-123 is Done', { JIRA_PAT: 'abc' }), 'PROJ-123 is Done');
});

test('LookupError messages are masked', () => {
  process.env.GITHUB_TOKEN = 'very-secret-value';
  try {
    assert.equal(new LookupError('http', 'failed with very-secret-value').message, 'failed with ***');
  } finally {
    delete process.env.GITHUB_TOKEN;
  }
});

test('an injected env is masked everywhere, not only process.env', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { formatText, formatMarkdown, formatJson } = require('../lib/format');
  const { analyze } = require('../lib/analyze');
  const { resolveOptions } = require('../lib/options');
  const { startMock } = require('./helpers/mock-server');
  const secret = 'injected-pat-0451';
  assert.equal(process.env.JIRA_PAT, undefined);
  const env = { JIRA_PAT: secret, GITHUB_API_URL: 'http://127.0.0.1:9', LINEAR_API_URL: 'http://127.0.0.1:9' };

  assert.equal(new LookupError('http', `x ${secret}`, { env }).message, 'x ***');

  // A tracker that echoes the token back in its error message.
  const jira = await startMock(() => ({ status: 404, json: { errorMessages: [`no issue for ${secret}`] } }));
  t.after(() => jira.close());
  env.JIRA_BASE_URL = jira.url;
  // A cache file whose parse error quotes its content, which holds the token.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-skips-mask-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cacheFile = path.join(dir, 'issues.json');
  fs.writeFileSync(cacheFile, `${secret} not json`);

  const config = resolveOptions({ cacheFile, cacheTtl: 60_000 }, env);
  const report = await analyze([{ file: 'a', line: 1, title: 't', kind: 'skip', rawRefs: [{ key: 'PROJ-1' }] }], config, { env });
  assert.match(report.issues[0].error.message, /no issue for \*\*\*/);
  assert.ok(report.notes.some((n) => /cache file ignored/.test(n)));
  assert.ok(!JSON.stringify(report).includes(secret), 'nothing in the report object');

  const leaky = { ...report, notes: [`note ${secret}`], issues: report.issues.map((i) => ({ ...i, title: `title ${secret}` })) };
  for (const out of [formatText(leaky, { env }), formatMarkdown(leaky, { env }), formatJson(leaky, { env })]) {
    assert.ok(!out.includes(secret));
  }
});

test('a secret quoted in a note is masked in the report object', async (t) => {
  // The cache test above cannot show this: Node shortens the JSON parse
  // error to its first ten characters, so the token never reaches the note.
  // A cache path through a file named after the token puts it in the note
  // whole: "cache not used: <dir> is not a folder".
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { analyze } = require('../lib/analyze');
  const { resolveOptions } = require('../lib/options');
  const secret = 'note-secret-pat-7712';
  const env = { JIRA_PAT: secret, GITHUB_API_URL: 'http://127.0.0.1:9', LINEAR_API_URL: 'http://127.0.0.1:9' };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-skips-mask-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const notAFolder = path.join(dir, secret);
  fs.writeFileSync(notAFolder, '');
  const { startMock } = require('./helpers/mock-server');
  const jira = await startMock(() => ({ status: 404, json: {} }));
  t.after(() => jira.close());
  env.JIRA_BASE_URL = jira.url;
  const config = resolveOptions({ cacheFile: path.join(notAFolder, 'issues.json'), cacheTtl: 60_000 }, env);
  const report = await analyze([{ file: 'a', line: 1, title: 't', kind: 'skip', rawRefs: [{ key: 'PROJ-1' }] }], config, { env });
  const note = report.notes.find((n) => /is not a folder/.test(n));
  assert.ok(note, `a cache note: ${JSON.stringify(report.notes)}`);
  assert.ok(note.includes('***'), note);
  assert.ok(!report.notes.some((n) => n.includes(secret)), JSON.stringify(report.notes));
});

test('a 410 is not_found, like a 404', () => {
  const { httpError } = require('../lib/http');
  assert.equal(httpError('x', { status: 410 }).kind, 'not_found');
  assert.equal(httpError('x', { status: 404 }).kind, 'not_found');
  assert.equal(httpError('x', { status: 418 }).kind, 'http');
});

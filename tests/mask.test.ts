import test = require('node:test');
import assert = require('node:assert/strict');
import { mask } from '../dist/lib/mask';
import { LookupError, httpError } from '../dist/lib/http';
import fs = require('node:fs');
import os = require('node:os');
import path = require('node:path');
import { formatText, formatMarkdown, formatJson } from '../dist/lib/format';
import { analyze } from '../dist/lib/analyze';
import { resolveOptions } from '../dist/lib/options';
import { startMock } from './helpers/mock-server';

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
  const secret = 'injected-pat-0451';
  assert.equal(process.env.JIRA_PAT, undefined);
  const env: Record<string, string> = { JIRA_PAT: secret, GITHUB_API_URL: 'http://127.0.0.1:9', LINEAR_API_URL: 'http://127.0.0.1:9' };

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
  const report = await analyze([{ file: 'a', line: 1, title: 't', kind: 'skip', rawRefs: [{ key: 'PROJ-1' }], origin: 'scan' }], config, { env });
  assert.match(report.issues[0].error!.message, /no issue for \*\*\*/);
  assert.ok(report.notes.some((n) => /cache file ignored/.test(n)));
  assert.ok(!JSON.stringify(report).includes(secret), 'nothing in the report object');

  const leaky = { ...report, notes: [`note ${secret}`], issues: report.issues.map((i) => ({ ...i, title: `title ${secret}` })) };
  for (const out of [formatText(leaky, { env }), formatMarkdown(leaky, { env }), formatJson(leaky, { env })]) {
    assert.ok(!out.includes(secret));
  }
});

test('a secret quoted in a note is masked in the report object', async (t) => {
  // Node cuts a JSON parse error short, so here the token reaches the note
  // through the path instead: a file named after it in place of the folder.
  const secret = 'note-secret-pat-7712';
  const env: Record<string, string> = { JIRA_PAT: secret, GITHUB_API_URL: 'http://127.0.0.1:9', LINEAR_API_URL: 'http://127.0.0.1:9' };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-skips-mask-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const notAFolder = path.join(dir, secret);
  fs.writeFileSync(notAFolder, '');
  const jira = await startMock(() => ({ status: 404, json: {} }));
  t.after(() => jira.close());
  env.JIRA_BASE_URL = jira.url;
  const config = resolveOptions({ cacheFile: path.join(notAFolder, 'issues.json'), cacheTtl: 60_000 }, env);
  const report = await analyze([{ file: 'a', line: 1, title: 't', kind: 'skip', rawRefs: [{ key: 'PROJ-1' }], origin: 'scan' }], config, { env });
  const note = report.notes.find((n) => /is not a folder/.test(n));
  assert.ok(note, `a cache note: ${JSON.stringify(report.notes)}`);
  assert.ok(note.includes('***'), note);
  assert.ok(!report.notes.some((n) => n.includes(secret)), JSON.stringify(report.notes));
});

test('a 410 is not_found, like a 404', () => {
  assert.equal(httpError('x', { status: 410 }).kind, 'not_found');
  assert.equal(httpError('x', { status: 404 }).kind, 'not_found');
  assert.equal(httpError('x', { status: 418 }).kind, 'http');
});

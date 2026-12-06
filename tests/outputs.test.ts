import test = require('node:test');
import assert = require('node:assert/strict');
import fs = require('node:fs');
import os = require('node:os');
import path = require('node:path');
import { formatMarkdown, formatJson, formatText } from '../dist/lib/format';
import { writeReports } from '../dist/lib/outputs';
import { resolveOptions } from '../dist/lib/options';
import { main } from '../dist/bin/stale-skips';
import { DEAD } from './helpers/env';
import { startMock } from './helpers/mock-server';
import type { MarkedTest, Report } from '../dist/lib/types';

// Hand-written in an older shape (no resolved_not_fixed, no origin), which the formatters still read.
function sampleReport(extra: object = {}): Report {
  return {
    tool: 'stale-skips',
    version: 1,
    generatedAt: '2026-12-06T10:00:00.000Z',
    mode: 'list',
    counts: { total: 5, stale: 1, blocked: 1, untracked: 2, unknown: 1, allowedUntracked: 1 },
    failures: [],
    notes: ['Linear is not configured: set LINEAR_API_KEY'],
    issues: [
      { id: 'jira:PROJ-1', label: 'PROJ-1', provider: 'jira', providerLabel: 'Jira', found: true, status: 'Done', done: true, resolution: "Won't Do", title: 'Totals | taxes <b>', url: 'https://example.atlassian.net/browse/PROJ-1', cached: true },
      { id: 'jira:PROJ-2', label: 'PROJ-2', provider: 'jira', providerLabel: 'Jira', found: true, status: 'In Progress', done: false, url: 'https://example.atlassian.net/browse/PROJ-2' },
      { id: 'linear:ENG-3', label: 'ENG-3', provider: 'linear', providerLabel: 'Linear', found: false, error: { kind: 'not_configured', message: 'Linear is not configured' } },
    ],
    tests: [
      { bucket: 'stale', file: 'tests/cart.spec.ts', line: 12, title: 'cart › totals', kind: 'fixme', refs: ['jira:PROJ-1'] },
      { bucket: 'blocked', file: 'tests/cart.spec.ts', line: 30, title: 'cart › coupons', kind: 'skip', refs: ['jira:PROJ-2'] },
      { bucket: 'unknown', file: 'tests/login.spec.ts', line: 5, title: 'login', kind: 'skip', refs: ['linear:ENG-3'], conditional: true, origin: 'scan' },
      { bucket: 'untracked', file: 'tests/a.spec.ts', line: 1, title: 'a', kind: 'skip', refs: [], reason: 'webkit only' },
      { bucket: 'untracked', file: 'tests/mobile/b.spec.ts', line: 2, title: 'b', kind: 'skip', refs: [], allowed: true },
    ],
    ...extra,
  } as unknown as Report;
}

test('markdown: counts, one table per bucket, blocked folded away', () => {
  const md = formatMarkdown(sampleReport());
  assert.match(md, /^## stale-skips: 1 stale skip to turn back on\n/);
  assert.match(md, /5 marked tests \(list mode\), 3 issues checked \(1 from cache\)\./);
  assert.match(md, /\| \*\*Stale\*\* \| 1 \|/);
  assert.match(md, /\| Untracked \| 2 \(1 allowed\) \|/);
  assert.match(md, /### Stale: turn these back on\n\n\| Test \| Marker \| Issue \| Status \|\n\|---\|---\|---\|---\|\n\| `tests\/cart\.spec\.ts:12` cart › totals \| fixme \| \[PROJ-1\]\(https:\/\/example\.atlassian\.net\/browse\/PROJ-1\) Totals \\\| taxes &lt;b&gt; \| Done \(Won't Do\) \|/);
  assert.match(md, /\| `tests\/login\.spec\.ts:5` login \| skip, conditional, found by scan \| ENG-3 \| Linear not configured \|/);
  assert.match(md, /\| `tests\/a\.spec\.ts:1` a \| skip \| webkit only \|/);
  assert.match(md, /\| `tests\/mobile\/b\.spec\.ts:2` b \| skip, allowed \| _no reason given_ \|/);
  assert.match(md, /<details><summary>Blocked: the issue is still open \(1\)<\/summary>/);
  assert.match(md, /> Linear is not configured: set LINEAR_API_KEY/);
  assert.ok(!md.includes('Failing the run'));
});

test('markdown: failures, an empty report and maxLines', () => {
  const failing = formatMarkdown(sampleReport({ failures: ['1 stale skip: the blocking issue is resolved'] }));
  assert.match(failing, /\*\*Failing the run:\*\* 1 stale skip: the blocking issue is resolved\./);

  const empty = formatMarkdown(sampleReport({ counts: { total: 0, stale: 0, blocked: 0, untracked: 0, unknown: 0, allowedUntracked: 0 }, issues: [], tests: [], notes: [] }));
  assert.match(empty, /^## stale-skips: no stale skips/);
  assert.ok(!empty.includes('###'));

  const many = sampleReport();
  many.tests = Array.from({ length: 5 }, (_, i) => ({ bucket: 'untracked', file: `t${i}.spec.ts`, line: 1, title: 't', kind: 'skip', refs: [] }) as unknown as MarkedTest);
  assert.match(formatMarkdown(many, { maxLines: 2 }), /\.\.\.and 3 more, in the JSON report\./);
  assert.match(formatText(many, { maxLines: 2 }), /\.\.\. and 3 more \(see the JSON report\)/);
});

test('JSON and markdown are masked', () => {
  process.env.JIRA_PAT = 'masked-in-output-123';
  try {
    const r = sampleReport({ notes: ['token masked-in-output-123 leaked'] });
    assert.ok(!formatJson(r).includes('masked-in-output-123'));
    assert.ok(!formatMarkdown(r).includes('masked-in-output-123'));
    assert.deepEqual(JSON.parse(formatJson(sampleReport())).counts, sampleReport().counts);
  } finally {
    delete process.env.JIRA_PAT;
  }
});

test('writeReports: files in outputDir, a shard suffix, and the step summary', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-skips-out-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const summary = path.join(dir, 'summary.md');
  fs.writeFileSync(summary, '# earlier step\n');
  const config = resolveOptions({ outputDir: 'reports', cwd: dir, cacheTtl: 0 }, {});

  const r = writeReports(sampleReport(), config, { env: { GITHUB_STEP_SUMMARY: summary } });
  assert.deepEqual(r.problems, []);
  assert.ok(fs.existsSync(path.join(dir, 'reports', 'stale-skips.json')));
  assert.ok(fs.existsSync(path.join(dir, 'reports', 'stale-skips.md')));
  const appended = fs.readFileSync(summary, 'utf8');
  assert.match(appended, /^# earlier step\n## stale-skips:/);

  writeReports(sampleReport({ shard: { current: 2, total: 3 } }), resolveOptions({ outputDir: 'reports', cwd: dir, stepSummary: false, cacheTtl: 0 }, {}), { env: { GITHUB_STEP_SUMMARY: summary } });
  assert.ok(fs.existsSync(path.join(dir, 'reports', 'stale-skips-shard-2-of-3.json')));
  assert.equal(fs.readFileSync(summary, 'utf8'), appended, 'stepSummary: false appends nothing');

  const bad = writeReports(sampleReport(), resolveOptions({ outputDir: path.join(summary, 'x'), cwd: dir, cacheTtl: 0 }, {}), { env: {} });
  assert.equal(bad.problems.length, 2, 'a write problem is reported, not thrown');
});

test('CLI: --json prints JSON, --markdown=file writes markdown', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-skips-cli-out-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'a.spec.js'), "test.skip('a', () => {});\nit.skip('b PROJ-1', () => {});\n");
  let out = '';
  const io = { env: { GITHUB_API_URL: DEAD, LINEAR_API_URL: DEAD }, cwd: dir, stdout: { write: (s: string) => { out += s; } }, stderr: { write() {} } };
  assert.equal(await main(['--json', '--markdown=report.md', '--no-cache'], io), 0);
  const json = JSON.parse(out);
  assert.equal(json.mode, 'scan');
  assert.equal(json.files, 1);
  assert.deepEqual(json.counts, { total: 2, stale: 0, resolved_not_fixed: 0, blocked: 0, untracked: 1, unknown: 1, allowedUntracked: 0 });
  assert.match(fs.readFileSync(path.join(dir, 'report.md'), 'utf8'), /## stale-skips: no stale skips/);

  out = '';
  await main(['--markdown', '--no-cache', '--output-dir', 'out'], io);
  assert.match(out, /^## stale-skips/);
  assert.ok(fs.existsSync(path.join(dir, 'out', 'stale-skips.json')));
});

test('includeTitles: titles stay out of a public repository step summary unless asked for', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-skips-titles-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const event = (isPrivate: boolean) => {
    const f = path.join(dir, `event-${isPrivate}.json`);
    fs.writeFileSync(f, JSON.stringify({ repository: { private: isPrivate } }));
    return f;
  };
  const run = (options: object, eventPath: string | undefined) => {
    const summary = path.join(dir, 'summary.md');
    fs.writeFileSync(summary, '');
    const config = resolveOptions({ outputDir: 'out', cwd: dir, cacheTtl: 0, ...options }, {});
    writeReports(sampleReport(), config, { env: { GITHUB_STEP_SUMMARY: summary, ...(eventPath ? { GITHUB_EVENT_PATH: eventPath } : {}) } });
    return {
      summary: fs.readFileSync(summary, 'utf8'),
      json: fs.readFileSync(path.join(dir, 'out', 'stale-skips.json'), 'utf8'),
      md: fs.readFileSync(path.join(dir, 'out', 'stale-skips.md'), 'utf8'),
    };
  };
  const title = /Totals \\\| taxes/;

  const pub = run({}, event(false));
  assert.doesNotMatch(pub.summary, title, 'public repository: no titles in the step summary');
  assert.match(pub.summary, /\[PROJ-1\]\(https:\/\/example\.atlassian\.net\/browse\/PROJ-1\)/);
  assert.match(pub.md, title, 'the files keep them by default');
  assert.match(pub.json, /"title": "Totals \| taxes <b>"/);

  assert.match(run({}, event(true)).summary, title, 'private repository');
  assert.match(run({}, undefined).summary, title, 'no event payload');
  assert.match(run({ includeTitles: true }, event(false)).summary, title, 'explicitly asked for');

  const none = run({ includeTitles: false }, event(true));
  for (const text of Object.values(none)) assert.doesNotMatch(text, /Totals/);
  // @ts-expect-error not a boolean
  assert.throws(() => resolveOptions({ includeTitles: 'no' }, {}), /includeTitles must be true or false/);
});

test('CLI --no-titles leaves issue titles out of what it prints', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-skips-cli-titles-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const gh = await startMock(() => ({ status: 200, json: { state: 'closed', state_reason: 'completed', title: 'Secret roadmap item' } }));
  t.after(() => gh.close());
  fs.writeFileSync(path.join(dir, 'a.spec.js'), "test.skip(true, 'example/repo#3');\n");
  const run = async (extra: string[]) => {
    let out = '';
    const io = { env: { GITHUB_API_URL: gh.url, LINEAR_API_URL: DEAD }, cwd: dir, stdout: { write: (s: string) => { out += s; } }, stderr: { write() {} } };
    await main(['--no-cache', ...extra], io);
    return out;
  };
  assert.match(await run([]), /Secret roadmap item/);
  assert.doesNotMatch(await run(['--no-titles']), /Secret roadmap item/);
  assert.doesNotMatch(await run(['--no-titles', '--json']), /Secret roadmap item/);
});

'use strict';

const { mask } = require('./mask');

const ORDER = ['stale', 'resolved_not_fixed', 'unknown', 'untracked', 'blocked'];
const HEADINGS = {
  stale: 'STALE: the blocking issue is resolved, turn these back on',
  resolved_not_fixed: 'RESOLVED_NOT_FIXED: the issue was closed without a fix, needs a decision',
  unknown: 'UNKNOWN: the issue could not be checked',
  untracked: 'UNTRACKED: no issue reference',
  blocked: 'BLOCKED: the issue is still open, the skip is fine',
};

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function issueState(issue) {
  if (!issue) return 'not looked up';
  if (issue.found) {
    const res = issue.resolution && issue.resolution.toLowerCase() !== String(issue.status).toLowerCase() ? ` (${issue.resolution})` : '';
    return `${issue.status}${res}`;
  }
  if (!issue.error) return 'unknown';
  // The reason is printed once, as a note at the end.
  if (issue.error.kind === 'not_configured') return `${issue.providerLabel} not configured`;
  return `${issue.error.kind.replace('_', ' ')}: ${issue.error.message}`;
}

function location(t) {
  return `${t.file}${t.line ? `:${t.line}` : ''}`;
}

function tags(t, report) {
  const out = [t.kind];
  if (t.conditional) out.push('conditional');
  if (t.origin === 'scan' && report.mode !== 'scan') out.push('found by scan');
  if (t.allowed) out.push('allowed');
  return out.join(', ');
}

function sortTests(tests) {
  return [...tests].sort((a, b) => ORDER.indexOf(a.bucket) - ORDER.indexOf(b.bucket)
    || String(a.file).localeCompare(String(b.file)) || (a.line || 0) - (b.line || 0));
}

/** The modes and context of a report, in one line. */
function describeRun(report) {
  const bits = [];
  if (report.mode === 'list') bits.push('list mode');
  if (report.mode === 'scan') bits.push('static scan');
  if (report.shard) bits.push(`shard ${report.shard.current} of ${report.shard.total}`);
  return bits.length ? ` (${bits.join(', ')})` : '';
}

/** A copy of the report with no issue titles, for outputs that should not carry them. */
function withoutTitles(report) {
  return { ...report, issues: report.issues.map(({ title, ...rest }) => rest) };
}

/** The issues the time budget left unchecked, in one line. */
function budgetLine(budget) {
  const shown = budget.starved.slice(0, 20).join(', ');
  const more = budget.starved.length > 20 ? ` and ${budget.starved.length - 20} more` : '';
  return `BUDGET: ${plural(budget.starved.length, 'issue')} not checked, the total time budget of ${budget.totalTimeout} ms ran out: ${shown}${more}. `
    + 'Raise totalTimeout, or set failOnBudget to fail the run when this happens.';
}

/** The summary printed at the end of a run. */
function formatText(report, { maxLines = 50, env = process.env } = {}) {
  const issues = new Map(report.issues.map((i) => [i.id, i]));
  const { counts } = report;
  const cached = report.issues.filter((i) => i.cached).length;
  const lines = [];
  lines.push(`stale-skips: ${plural(counts.total, 'marked test')}${describeRun(report)}, `
    + `${plural(report.issues.length, 'issue')} checked${cached ? ` (${cached} from cache)` : ''}`);
  lines.push('');
  const pad = (s, n) => s + ' '.repeat(Math.max(1, n - s.length));
  lines.push(`  ${pad('STALE', 20)}${counts.stale}`);
  lines.push(`  ${pad('RESOLVED_NOT_FIXED', 20)}${counts.resolved_not_fixed || 0}`);
  lines.push(`  ${pad('BLOCKED', 20)}${counts.blocked}`);
  lines.push(`  ${pad('UNTRACKED', 20)}${counts.untracked}${counts.allowedUntracked ? ` (${counts.allowedUntracked} allowed)` : ''}`);
  lines.push(`  ${pad('UNKNOWN', 20)}${counts.unknown}`);
  if (report.budget) lines.push('', budgetLine(report.budget));

  const sorted = sortTests(report.tests);
  for (const bucket of ORDER) {
    const list = sorted.filter((t) => t.bucket === bucket);
    if (!list.length) continue;
    lines.push('', HEADINGS[bucket]);
    for (const t of list.slice(0, maxLines)) {
      lines.push(`  ${location(t)}  ${t.title}  [${tags(t, report)}]`);
      if (bucket === 'untracked') {
        lines.push(`      ${t.reason ? `reason: ${JSON.stringify(t.reason)}` : 'no reason given'}`);
      }
      for (const id of t.refs) {
        const issue = issues.get(id);
        const title = issue && issue.title ? `  ${JSON.stringify(issue.title)}` : '';
        lines.push(`      ${issue ? issue.label : id}  ${issueState(issue)}${title}`);
      }
    }
    if (list.length > maxLines) lines.push(`  ... and ${list.length - maxLines} more (see the JSON report)`);
  }
  for (const note of report.notes || []) lines.push('', `note: ${note}`);
  if (report.failures.length) {
    lines.push('', `stale-skips: failing the run: ${report.failures.join('; ')}`);
  }
  return mask(lines.join('\n'), env);
}

module.exports = { formatText, issueState, sortTests, describeRun, plural, budgetLine, withoutTitles, ORDER, HEADINGS };

// ------------------------------------------------------------ markdown

function cell(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/\r?\n/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\|/g, '\\|');
}

function code(value) {
  return `\`${String(value).replace(/`/g, "'").replace(/\|/g, '\\|')}\``;
}

function issueLink(issue, id) {
  if (!issue) return cell(id);
  const label = cell(issue.label);
  const linked = issue.url ? `[${label}](${issue.url})` : label;
  return issue.title ? `${linked} ${cell(issue.title)}` : linked;
}

function mdState(issue) {
  if (!issue) return 'not looked up';
  if (issue.found) return cell(issueState(issue));
  if (issue.error && issue.error.kind === 'not_configured') return `${cell(issue.providerLabel)} not configured`;
  return issue.error ? `${cell(issue.error.kind.replace('_', ' '))}: ${cell(issue.error.message)}` : 'unknown';
}

/**
 * A markdown report for a pull request comment or $GITHUB_STEP_SUMMARY:
 * the counts, then a table per bucket. Blocked tests are folded away,
 * because they need no action.
 */
function formatMarkdown(report, { maxLines = 50, env = process.env } = {}) {
  const issues = new Map(report.issues.map((i) => [i.id, i]));
  const { counts } = report;
  const out = [];
  const headline = counts.stale
    ? `${plural(counts.stale, 'stale skip')} to turn back on`
    : 'no stale skips';
  out.push(`## stale-skips: ${headline}`);
  out.push('');
  const cached = report.issues.filter((i) => i.cached).length;
  out.push(`${plural(counts.total, 'marked test')}${describeRun(report)}, ${plural(report.issues.length, 'issue')} checked${cached ? ` (${cached} from cache)` : ''}.`);
  out.push('');
  out.push('| Bucket | Tests | Meaning |');
  out.push('|---|---:|---|');
  out.push(`| **Stale** | ${counts.stale} | the blocking issue is resolved: turn the test back on |`);
  out.push(`| Resolved, not fixed | ${counts.resolved_not_fixed || 0} | the issue was closed without a fix: needs a decision |`);
  out.push(`| Unknown | ${counts.unknown} | the issue could not be checked |`);
  out.push(`| Untracked | ${counts.untracked}${counts.allowedUntracked ? ` (${counts.allowedUntracked} allowed)` : ''} | no issue reference |`);
  out.push(`| Blocked | ${counts.blocked} | the issue is still open |`);
  if (report.budget) out.push('', `**${cell(budgetLine(report.budget))}**`);

  const sorted = sortTests(report.tests);
  const section = (bucket, heading, header, row, fold) => {
    const list = sorted.filter((t) => t.bucket === bucket);
    if (!list.length) return;
    out.push('');
    if (fold) out.push(`<details><summary>${heading} (${list.length})</summary>`, '');
    else out.push(`### ${heading}`, '');
    out.push(header, header.replace(/[^|]+/g, '---'));
    for (const t of list.slice(0, maxLines)) out.push(row(t));
    if (list.length > maxLines) out.push('', `...and ${list.length - maxLines} more, in the JSON report.`);
    if (fold) out.push('', '</details>');
  };
  const where = (t) => `${code(`${t.file}${t.line ? `:${t.line}` : ''}`)} ${cell(t.title)}`;
  const marker = (t) => [t.kind, t.conditional ? 'conditional' : '', t.origin === 'scan' && report.mode !== 'scan' ? 'found by scan' : ''].filter(Boolean).join(', ');
  const refsCol = (t, fn) => t.refs.map((id) => fn(issues.get(id), id)).join('<br>');

  section('stale', 'Stale: turn these back on', '| Test | Marker | Issue | Status |',
    (t) => `| ${where(t)} | ${marker(t)} | ${refsCol(t, issueLink)} | ${refsCol(t, (i) => mdState(i))} |`);
  section('resolved_not_fixed', 'Resolved, not fixed: needs a decision', '| Test | Marker | Issue | Status |',
    (t) => `| ${where(t)} | ${marker(t)} | ${refsCol(t, issueLink)} | ${refsCol(t, (i) => mdState(i))} |`);
  section('unknown', 'Unknown: could not be checked', '| Test | Marker | Issue | Problem |',
    (t) => `| ${where(t)} | ${marker(t)} | ${refsCol(t, issueLink)} | ${refsCol(t, (i) => mdState(i))} |`);
  section('untracked', 'Untracked: no issue reference', '| Test | Marker | Reason |',
    (t) => `| ${where(t)} | ${marker(t)}${t.allowed ? ', allowed' : ''} | ${t.reason ? cell(t.reason) : '_no reason given_'} |`);
  section('blocked', 'Blocked: the issue is still open', '| Test | Marker | Issue | Status |',
    (t) => `| ${where(t)} | ${marker(t)} | ${refsCol(t, issueLink)} | ${refsCol(t, (i) => mdState(i))} |`, true);

  if (report.notes && report.notes.length) {
    out.push('');
    for (const n of report.notes) out.push(`> ${cell(n)}`);
  }
  if (report.failures.length) out.push('', `**Failing the run:** ${cell(report.failures.join('; '))}.`);
  return mask(`${out.join('\n')}\n`, env);
}

/** The JSON report, masked. */
function formatJson(report, { env = process.env } = {}) {
  return mask(`${JSON.stringify(report, null, 2)}\n`, env);
}

module.exports.formatMarkdown = formatMarkdown;
module.exports.formatJson = formatJson;

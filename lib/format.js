'use strict';

const { mask } = require('./mask');

const ORDER = ['stale', 'unknown', 'untracked', 'blocked'];
const HEADINGS = {
  stale: 'STALE: the blocking issue is resolved, turn these back on',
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

/** The summary printed at the end of a run. */
function formatText(report, { maxLines = 50 } = {}) {
  const issues = new Map(report.issues.map((i) => [i.id, i]));
  const { counts } = report;
  const cached = report.issues.filter((i) => i.cached).length;
  const lines = [];
  lines.push(`stale-skips: ${plural(counts.total, 'marked test')}${describeRun(report)}, `
    + `${plural(report.issues.length, 'issue')} checked${cached ? ` (${cached} from cache)` : ''}`);
  lines.push('');
  const pad = (s, n) => s + ' '.repeat(Math.max(1, n - s.length));
  lines.push(`  ${pad('STALE', 11)}${counts.stale}`);
  lines.push(`  ${pad('BLOCKED', 11)}${counts.blocked}`);
  lines.push(`  ${pad('UNTRACKED', 11)}${counts.untracked}${counts.allowedUntracked ? ` (${counts.allowedUntracked} allowed)` : ''}`);
  lines.push(`  ${pad('UNKNOWN', 11)}${counts.unknown}`);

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
  return mask(lines.join('\n'));
}

module.exports = { formatText, issueState, sortTests, describeRun, plural, ORDER, HEADINGS };

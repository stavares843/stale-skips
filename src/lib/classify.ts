import type { Bucket, Config, Counts } from './types';

export const BUCKETS: Bucket[] = ['stale', 'resolved_not_fixed', 'blocked', 'untracked', 'unknown'];

/** What classify reads of an issue record. */
export interface IssueState {
  found: boolean;
  done?: boolean;
  notFixed?: boolean;
  error?: { kind: string; message: string };
}

/** One open issue keeps a test blocked: the skip still has a reason. */
export function bucketFor(test: { refs: string[] }, issues: Map<string, IssueState | undefined>): Bucket {
  if (!test.refs.length) return 'untracked';
  const records = test.refs.map((id) => issues.get(id));
  if (records.some((r) => r && r.found && !r.done && !r.notFixed)) return 'blocked';
  if (records.some((r) => !r || !r.found)) return 'unknown';
  if (records.some((r) => r!.notFixed)) return 'resolved_not_fixed';
  return 'stale';
}

function isAllowed(test: { file: string }, allow: Config['allowUntracked']): boolean {
  if (!allow.globs.length) return false;
  const file = String(test.file).replace(/\\/g, '/');
  return allow.globs.some((re) => re.test(file));
}

/** Bucket every test and decide whether the run should fail. */
export function classify<T extends { refs: string[]; file: string }>(
  tests: T[],
  issues: Map<string, IssueState | undefined>,
  config: Pick<Config, 'failOn' | 'allowUntracked' | 'failOnLookupError'>,
): { tests: (T & { bucket: Bucket; allowed?: boolean })[]; counts: Counts; failures: string[] } {
  const counts: Counts = { total: tests.length, stale: 0, resolved_not_fixed: 0, blocked: 0, untracked: 0, unknown: 0, allowedUntracked: 0 };
  const out = tests.map((t) => {
    const bucket = bucketFor(t, issues);
    const allowed = bucket === 'untracked' && isAllowed(t, config.allowUntracked);
    counts[bucket]++;
    if (allowed) counts.allowedUntracked++;
    return { ...t, bucket, allowed: allowed || undefined };
  });

  const failures: string[] = [];
  if (config.failOn.has('stale') && counts.stale) {
    failures.push(`${counts.stale} stale skip${counts.stale === 1 ? '' : 's'}: the blocking issue is resolved`);
  }
  if (config.failOn.has('resolved_not_fixed') && counts.resolved_not_fixed) {
    const n = counts.resolved_not_fixed;
    failures.push(`${n} skip${n === 1 ? '' : 's'} whose blocking issue was closed without a fix: needs a decision`);
  }
  if (config.failOn.has('untracked')) {
    const n = counts.untracked - counts.allowedUntracked;
    if (n > config.allowUntracked.count) {
      failures.push(`${n} untracked skip${n === 1 ? '' : 's'}${config.allowUntracked.count ? `, more than the ${config.allowUntracked.count} allowed` : ''}`);
    }
  }
  if (config.failOn.has('unknown') && counts.unknown) {
    failures.push(`${counts.unknown} skip${counts.unknown === 1 ? '' : 's'} whose issue could not be checked`);
  }
  if (config.failOnLookupError) {
    const failed = [...issues.values()].filter((r) => r && r.error);
    if (failed.length) failures.push(`${failed.length} issue lookup${failed.length === 1 ? '' : 's'} failed`);
  }
  return { tests: out, counts, failures };
}

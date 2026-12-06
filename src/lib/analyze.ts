import { createProviders, lookupAll, routeRef } from './lookup';
import { Cache } from './cache';
import { classify } from './classify';
import { refId } from './keys';
import { mask } from './mask';
import { plural } from './format';
import type { Config, Entry, Env, IssueRef, Mode, Report } from './types';

/** The pipeline shared by the reporter and the CLI: route, look up once, bucket, decide. */
export async function analyze(
  entries: Entry[],
  config: Config,
  { env = process.env, mode = 'run', shard }: { env?: Env; mode?: Mode; shard?: { current: number; total: number } | null } = {},
): Promise<Report> {
  const providers = createProviders(env, config);
  const routing = { providers, linearTeams: config.linearTeams, jiraProjects: config.jiraProjects };

  const refs: IssueRef[] = [];
  const tests = entries.map((e) => {
    const ids: string[] = [];
    for (const raw of e.rawRefs || []) {
      const ref = routeRef(raw, routing);
      const id = refId(ref);
      if (!ids.includes(id)) {
        ids.push(id);
        refs.push(ref);
      }
    }
    const { rawRefs: _rawRefs, commentRefs: _commentRefs, scope: _scope, ...rest } = e;
    return { ...rest, refs: ids };
  });

  const notes: string[] = [];
  const cache = new Cache({ file: config.cacheFile, ttl: config.cacheTtl });
  const issues = refs.length
    ? await lookupAll(refs, { providers, cache, timeout: config.timeout, totalTimeout: config.totalTimeout, doneStatuses: config.doneStatusSets, notFixedResolutions: config.notFixedSet, env })
    : new Map();
  if (cache.problem) notes.push(cache.problem);
  const saveProblem = cache.save();
  if (saveProblem) notes.push(saveProblem);

  const missing = new Set<string>();
  for (const issue of issues.values()) {
    if (issue.error && issue.error.kind === 'not_configured') missing.add(issue.error.message);
  }
  notes.push(...missing);

  const { tests: bucketed, counts, failures } = classify(tests, issues, config);
  // Listed on their own: a stale skip can hide behind any issue the budget left unchecked.
  const starved = [...issues.values()].filter((i) => i.error && i.error.kind === 'budget').map((i) => i.label);
  const budget = starved.length ? { totalTimeout: config.totalTimeout, starved } : undefined;
  if (budget && config.failOnBudget) {
    failures.push(`${plural(starved.length, 'issue')} not checked: the total time budget of ${config.totalTimeout} ms ran out`);
  }
  return {
    tool: 'stale-skips',
    version: 1,
    generatedAt: new Date().toISOString(),
    mode,
    shard: shard && shard.total > 1 ? { current: shard.current, total: shard.total } : undefined,
    counts,
    budget,
    failures,
    notes: notes.map((n) => mask(n, env)),
    // Masked here too: callers of analyze() get the report object itself.
    issues: [...issues.values()].map((i) => (i.error ? { ...i, error: { ...i.error, message: mask(i.error.message, env) } } : i)),
    tests: bucketed,
  };
}

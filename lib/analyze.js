'use strict';

const { createProviders, lookupAll, routeRef } = require('./lookup');
const { Cache } = require('./cache');
const { classify } = require('./classify');
const { refId } = require('./keys');
const { mask } = require('./mask');

/**
 * The shared pipeline of the reporter and the CLI: route every reference to
 * a provider, look each issue up once, bucket the tests and decide whether
 * to fail. entries come from collectFromSuite() or scanFiles().
 */
async function analyze(entries, config, { env = process.env, mode = 'run', shard } = {}) {
  const providers = createProviders(env, config);
  const routing = { providers, linearTeams: config.linearTeams, jiraProjects: config.jiraProjects };

  const refs = [];
  const tests = entries.map((e) => {
    const ids = [];
    for (const raw of e.rawRefs || []) {
      const ref = routeRef(raw, routing);
      const id = refId(ref);
      if (!ids.includes(id)) {
        ids.push(id);
        refs.push(ref);
      }
    }
    const { rawRefs, commentRefs, scope, ...rest } = e;
    return { ...rest, refs: ids };
  });

  const notes = [];
  const cache = new Cache({ file: config.cacheFile, ttl: config.cacheTtl });
  const issues = refs.length
    ? await lookupAll(refs, { providers, cache, timeout: config.timeout, totalTimeout: config.totalTimeout, doneStatuses: config.doneStatusSets, notFixedResolutions: config.notFixedSet, env })
    : new Map();
  if (cache.problem) notes.push(cache.problem);
  const saveProblem = cache.save();
  if (saveProblem) notes.push(saveProblem);

  const missing = new Set();
  for (const issue of issues.values()) {
    if (issue.error && issue.error.kind === 'not_configured') missing.add(issue.error.message);
  }
  notes.push(...missing);

  const { tests: bucketed, counts, failures } = classify(tests, issues, config);
  // Issues the time budget left unchecked: listed on their own, because a
  // stale skip can hide behind any of them.
  const starved = [...issues.values()].filter((i) => i.error && i.error.kind === 'budget').map((i) => i.label);
  const budget = starved.length ? { totalTimeout: config.totalTimeout, starved } : undefined;
  if (budget && config.failOnBudget) {
    failures.push(`${starved.length} issue${starved.length === 1 ? '' : 's'} not checked: the total time budget of ${config.totalTimeout} ms ran out`);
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
    // Masked here as well as when printed: the report object itself is
    // handed to callers of analyze() and written by other tools.
    issues: [...issues.values()].map((i) => (i.error ? { ...i, error: { ...i.error, message: mask(i.error.message, env) } } : i)),
    tests: bucketed,
  };
}

module.exports = { analyze };

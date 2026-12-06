'use strict';

const jira = require('./providers/jira');
const linear = require('./providers/linear');
const github = require('./providers/github');
const { LookupError, request } = require('./http');
const { refId, refLabel } = require('./keys');
const { mask } = require('./mask');

const PROVIDERS = { jira, linear, github };
const CONCURRENCY = 4;

/**
 * Stops calls to one provider after the first sign that it is down: a
 * network error, a timeout, a 5xx answer or a rate limit. Later lookups for
 * that provider fail at once without touching the network, so an outage
 * costs one timeout, not one per issue. A 4xx (a wrong key, a missing
 * permission) is about that one issue and does not trip it.
 */
class Breaker {
  constructor() {
    this.reason = undefined;
  }

  trip(reason) {
    if (!this.reason) this.reason = reason;
  }

  /** Trip when this error says the provider as a whole is in trouble. */
  consider(err) {
    if (!err) return;
    if (err.kind === 'network' || err.kind === 'timeout' || (err.kind === 'http' && (err.status >= 500 || err.status === 429))) {
      this.trip(err.message);
    }
  }
}

/** A request function that honours a breaker, a per-request timeout and a deadline. */
function guardedRequest({ breaker, timeout, deadline, providerLabel, env = process.env }) {
  return async (url, init = {}) => {
    const label = init.label || providerLabel;
    if (breaker.reason) {
      throw new LookupError('not_sent', `${label}: not sent, ${providerLabel} calls stopped after an earlier failure (${breaker.reason})`, { env });
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new LookupError('budget', `${label}: not sent, the total time budget is used up`, { env });
    const byBudget = remaining < timeout;
    try {
      const res = await request(url, { ...init, env, timeout: byBudget ? remaining : timeout });
      if (res.status >= 500 || res.status === 429) breaker.trip(`${label}: HTTP ${res.status}`);
      return res;
    } catch (err) {
      if (err.kind === 'timeout' && byBudget) throw new LookupError('budget', `${label}: the total time budget ran out while waiting`, { env });
      breaker.consider(err);
      throw err;
    }
  };
}

function normaliseDoneStatuses(value) {
  if (value === undefined || value === null) return {};
  const toSet = (list, name) => {
    if (!Array.isArray(list) || !list.every((s) => typeof s === 'string' && s.trim())) {
      throw new Error(`${name} must be an array of status names`);
    }
    return new Set(list.map((s) => s.trim().toLowerCase()));
  };
  if (Array.isArray(value)) {
    const all = toSet(value, 'doneStatuses');
    return { jira: all, linear: all, github: all };
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (!PROVIDERS[k]) throw new Error(`doneStatuses has an unknown provider '${k}'; use jira, linear or github`);
      out[k] = toSet(v, `doneStatuses.${k}`);
    }
    return out;
  }
  throw new Error('doneStatuses must be an array of status names, or { jira, linear, github } of arrays');
}

/** notFixedResolutions as a set of lower-case names, or undefined for the defaults. */
function normaliseNotFixed(value) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || !value.every((s) => typeof s === 'string' && s.trim())) {
    throw new Error('notFixedResolutions must be an array of Jira resolution names');
  }
  return new Set(value.map((s) => s.trim().toLowerCase()));
}

function createProviders(env, options = {}) {
  const out = {};
  for (const [name, mod] of Object.entries(PROVIDERS)) out[name] = mod.create(env, options);
  return out;
}

/**
 * Decide which provider a bare PROJ-123 key belongs to. Keys of a prefix
 * listed in linearTeams go to Linear and in jiraProjects to Jira. Otherwise
 * a hint from the annotation type decides. Then Jira when JIRA_BASE_URL is
 * set, even without credentials (the lookup then reports what is missing),
 * else Linear when LINEAR_API_KEY is set, else Jira.
 */
function routeRef(ref, { providers, linearTeams, jiraProjects }) {
  if (ref.provider) return ref;
  const prefix = ref.key.split('-')[0];
  let provider;
  if (linearTeams && linearTeams.has(prefix)) provider = 'linear';
  else if (jiraProjects && jiraProjects.has(prefix)) provider = 'jira';
  else if (ref.hint) provider = ref.hint;
  else if (providers.jira.configured || providers.jira.present) provider = 'jira';
  else if (providers.linear.configured) provider = 'linear';
  else provider = 'jira';
  return { provider, key: ref.key };
}

async function pool(items, size, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i]);
    }
  });
  await Promise.all(workers);
}

/**
 * Look up every reference once. refs must already be routed. Returns a Map
 * from refId to an issue record:
 *   { id, label, provider, providerLabel, found, status, done, notFixed,
 *     resolution, title, url, cached, error: { kind, message } }
 * Never throws for a lookup problem; it is recorded on the issue.
 *
 * The cache keeps what the provider answered (status, category, state type,
 * state_reason, resolution), never done or notFixed: those are worked out
 * after reading, so changing doneStatuses takes effect on the next run.
 */
async function lookupAll(refs, { providers, cache, timeout = 10_000, totalTimeout = 30_000, doneStatuses = {}, notFixedResolutions, env = process.env }) {
  const deadline = Date.now() + totalTimeout;
  const breakers = {};
  const results = new Map();
  const unique = [];
  for (const ref of refs) {
    const id = refId(ref);
    if (!results.has(id)) {
      results.set(id, undefined);
      unique.push(ref);
    }
  }

  const lookupOne = async (ref) => {
    const id = refId(ref);
    const provider = providers[ref.provider];
    const record = { id, label: refLabel(ref), provider: ref.provider, providerLabel: provider ? provider.label : ref.provider, found: false };
    results.set(id, record);
    if (!provider || !provider.configured) {
      record.error = { kind: 'not_configured', message: `${record.providerLabel} is not configured: ${provider ? provider.missing : 'unknown provider'}` };
      if (provider && provider.urlFor) record.url = provider.urlFor(ref);
      return;
    }
    if (provider.urlFor) record.url = provider.urlFor(ref);
    const settle = (raw, cached) => {
      const judged = provider.judge(raw, { doneStatuses: doneStatuses[ref.provider], notFixedResolutions });
      record.status = raw.status;
      if (raw.title !== undefined) record.title = raw.title;
      if (raw.url !== undefined) record.url = raw.url;
      Object.assign(record, judged, { found: true, cached });
      if (record.resolution === undefined) delete record.resolution;
    };
    const hit = cache && cache.get(provider.identity, id);
    if (hit) {
      settle(hit, true);
      return;
    }
    breakers[ref.provider] = breakers[ref.provider] || new Breaker();
    try {
      const raw = await provider.lookup(ref, {
        request: guardedRequest({ breaker: breakers[ref.provider], timeout, deadline, providerLabel: provider.label, env }),
      });
      settle(raw, false);
      if (cache) cache.set(provider.identity, id, raw);
    } catch (err) {
      if (!(err instanceof LookupError)) {
        record.error = { kind: 'http', message: mask(`${record.label}: ${err && err.message}`, env) };
      } else {
        breakers[ref.provider].consider(err);
        record.error = { kind: err.kind, message: mask(err.message, env) };
      }
    }
  };

  // Each provider has its own pool of requests and runs beside the others,
  // so a slow tracker cannot use up the slots or the time of a fast one.
  // They share the deadline: the run as a whole still takes no longer than
  // totalTimeout.
  const byProvider = new Map();
  for (const ref of unique) {
    if (!byProvider.has(ref.provider)) byProvider.set(ref.provider, []);
    byProvider.get(ref.provider).push(ref);
  }
  await Promise.all([...byProvider.values()].map((list) => pool(list, CONCURRENCY, lookupOne)));
  return results;
}

module.exports = { lookupAll, routeRef, createProviders, normaliseDoneStatuses, normaliseNotFixed, Breaker, guardedRequest, PROVIDERS };

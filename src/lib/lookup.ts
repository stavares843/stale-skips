import jira = require('./providers/jira');
import linear = require('./providers/linear');
import github = require('./providers/github');
import { LookupError, request } from './http';
import type { HttpResponse, RequestOptions } from './http';
import { refId, refLabel } from './keys';
import { mask } from './mask';
import type { Cache } from './cache';
import type { Provider, ProviderOptions, RawIssue } from './provider';
import type { DoneStatusSets, Env, Issue, IssueRef, ProviderName } from './types';
import { errorMessage } from './errors';

const PROVIDER_FACTORIES: Record<ProviderName, { create(env: Env, options?: ProviderOptions): Provider }> = { jira, linear, github };
const CONCURRENCY = 4;

export type Providers = Record<ProviderName, Provider>;

/**
 * Stops calls to a provider after the first sign it is down (network, timeout,
 * 5xx, rate limit), so an outage costs one timeout, not one per issue.
 */
class Breaker {
  reason: string | undefined = undefined;

  trip(reason: string): void {
    if (!this.reason) this.reason = reason;
  }

  /** A 4xx is about one issue and does not trip it. */
  consider(err: { kind?: string; status?: number; message: string } | undefined): void {
    if (!err) return;
    if (err.kind === 'network' || err.kind === 'timeout' || (err.kind === 'http' && ((err.status as number) >= 500 || err.status === 429))) {
      this.trip(err.message);
    }
  }
}

/** A request function that honours a breaker, a per-request timeout and a deadline. */
function guardedRequest({ breaker, timeout, deadline, providerLabel, env = process.env }: {
  breaker: Breaker;
  timeout: number;
  deadline: number;
  providerLabel: string;
  env?: Env;
}): (url: string, init?: RequestOptions) => Promise<HttpResponse> {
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
    } catch (err: unknown) {
      // Any other failure reaches lookupAll, which is where the breaker considers it.
      if (err instanceof LookupError && err.kind === 'timeout' && byBudget) throw new LookupError('budget', `${label}: the total time budget ran out while waiting`, { env });
      throw err;
    }
  };
}

/** A list of names as a trimmed, lower-case set; message is thrown for anything else. */
function nameSet(list: unknown, message: string): Set<string> {
  if (!Array.isArray(list) || !list.every((s) => typeof s === 'string' && s.trim())) throw new Error(message);
  return new Set((list as string[]).map((s) => s.trim().toLowerCase()));
}

export function normaliseDoneStatuses(value: unknown): DoneStatusSets {
  if (value === undefined || value === null) return {};
  const toSet = (list: unknown, name: string): Set<string> => nameSet(list, `${name} must be an array of status names`);
  if (Array.isArray(value)) {
    const all = toSet(value, 'doneStatuses');
    return { jira: all, linear: all, github: all };
  }
  if (typeof value === 'object') {
    const out: DoneStatusSets = {};
    for (const [k, v] of Object.entries(value)) {
      if (!(PROVIDER_FACTORIES as Record<string, unknown>)[k]) throw new Error(`doneStatuses has an unknown provider '${k}'; use jira, linear or github`);
      out[k as ProviderName] = toSet(v, `doneStatuses.${k}`);
    }
    return out;
  }
  throw new Error('doneStatuses must be an array of status names, or { jira, linear, github } of arrays');
}

/** notFixedResolutions as a set of lower-case names, or undefined for the defaults. */
export function normaliseNotFixed(value: unknown): Set<string> | undefined {
  if (value === undefined || value === null) return undefined;
  return nameSet(value, 'notFixedResolutions must be an array of Jira resolution names');
}

export function createProviders(env: Env, options: ProviderOptions = {}): Providers {
  const out = {} as Providers;
  for (const [name, mod] of Object.entries(PROVIDER_FACTORIES)) out[name as ProviderName] = mod.create(env, options);
  return out;
}

/**
 * Route a bare PROJ-123: linearTeams, jiraProjects, the annotation hint, then
 * Jira when JIRA_BASE_URL is set (even unconfigured), Linear when it has a key, else Jira.
 */
export function routeRef(
  ref: IssueRef & { hint?: ProviderName },
  { providers, linearTeams, jiraProjects }: { providers: Providers; linearTeams?: Set<string>; jiraProjects?: Set<string> },
): IssueRef {
  if (ref.provider) return ref;
  const prefix = (ref.key as string).split('-')[0];
  let provider: ProviderName;
  if (linearTeams && linearTeams.has(prefix)) provider = 'linear';
  else if (jiraProjects && jiraProjects.has(prefix)) provider = 'jira';
  else if (ref.hint) provider = ref.hint;
  else if (providers.jira.configured || providers.jira.present) provider = 'jira';
  else if (providers.linear.configured) provider = 'linear';
  else provider = 'jira';
  return { provider, key: ref.key };
}

async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>): Promise<void> {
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
 * Look up every routed reference once; a Map from refId to an issue record.
 * Never throws for a lookup problem. The cache keeps raw answers, so done is judged per run.
 */
export async function lookupAll(refs: IssueRef[], {
  providers,
  cache,
  timeout = 10_000,
  totalTimeout = 30_000,
  doneStatuses = {},
  notFixedResolutions,
  env = process.env,
}: {
  providers: Providers;
  cache?: Cache;
  timeout?: number;
  totalTimeout?: number;
  doneStatuses?: DoneStatusSets;
  notFixedResolutions?: Set<string>;
  env?: Env;
}): Promise<Map<string, Issue>> {
  const deadline = Date.now() + totalTimeout;
  const breakers: Partial<Record<ProviderName, Breaker>> = {};
  // A record per unique reference, in first-seen order; lookups fill them in.
  const results = new Map<string, Issue>();
  const unique: [IssueRef, Issue][] = [];
  for (const ref of refs) {
    const id = refId(ref);
    if (results.has(id)) continue;
    const name = ref.provider as ProviderName;
    const record: Issue = { id, label: refLabel(ref), provider: name, providerLabel: providers[name] ? providers[name].label : name, found: false };
    results.set(id, record);
    unique.push([ref, record]);
  }

  const lookupOne = async ([ref, record]: [IssueRef, Issue]): Promise<void> => {
    const name = record.provider;
    const provider: Provider | undefined = providers[name];
    if (!provider || !provider.configured) {
      record.error = { kind: 'not_configured', message: `${record.providerLabel} is not configured: ${provider ? provider.missing : 'unknown provider'}` };
      return;
    }
    if (provider.urlFor) record.url = provider.urlFor(ref);
    const settle = (raw: RawIssue, cached: boolean): void => {
      const judged = provider.judge(raw, { doneStatuses: doneStatuses[name], notFixedResolutions });
      record.status = raw.status;
      if (raw.title !== undefined) record.title = raw.title;
      if (raw.url !== undefined) record.url = raw.url;
      Object.assign(record, judged, { found: true, cached });
      if (record.resolution === undefined) delete record.resolution;
    };
    const hit = cache && cache.get(provider.identity, record.id);
    if (hit) {
      settle(hit, true);
      return;
    }
    const breaker = breakers[name] ??= new Breaker();
    try {
      const raw = await provider.lookup(ref, {
        request: guardedRequest({ breaker, timeout, deadline, providerLabel: provider.label, env }),
      });
      settle(raw, false);
      if (cache) cache.set(provider.identity, record.id, raw);
    } catch (err: unknown) {
      if (!(err instanceof LookupError)) {
        record.error = { kind: 'http', message: mask(`${record.label}: ${errorMessage(err)}`, env) };
      } else {
        breaker.consider(err);
        record.error = { kind: err.kind, message: mask(err.message, env) };
      }
    }
  };

  // A pool per provider, so a slow tracker cannot use up a fast one's slots; they share the deadline.
  const byProvider = new Map<string | undefined, [IssueRef, Issue][]>();
  for (const item of unique) {
    const list = byProvider.get(item[0].provider) || [];
    list.push(item);
    byProvider.set(item[0].provider, list);
  }
  await Promise.all([...byProvider.values()].map((list) => pool(list, CONCURRENCY, lookupOne)));
  return results;
}

import { keyContext } from './keys';
import { normaliseDoneStatuses, normaliseNotFixed } from './lookup';
import { globToRegExp } from './glob';
import { defaultCacheFile } from './cache';
import type { Config, Env, FailOn, Options } from './types';

export const DEFAULTS = {
  failOn: [] as FailOn[],
  allowUntracked: undefined,
  failOnLookupError: false,
  failOnBudget: false,
  projects: undefined,
  ignorePrefixes: undefined,
  linearTeams: undefined,
  jiraProjects: undefined,
  githubRepo: undefined,
  doneStatuses: undefined,
  notFixedResolutions: undefined,
  jiraApiVersion: 2,
  annotationTypes: ['issue', 'jira', 'blocked-by', 'linear', 'github'],
  timeout: 10_000,
  totalTimeout: 30_000,
  outputDir: 'stale-skips-report',
  cacheFile: undefined,
  cacheTtl: 15 * 60_000,
  stepSummary: true,
  includeTitles: undefined,
  scanSources: true,
  maxLines: 50,
};

export const FAIL_ON: FailOn[] = ['stale', 'resolved_not_fixed', 'untracked', 'unknown'];

// Playwright copies reporter options into other reporters' output and CI artifacts,
// so credentials come from the environment only and secret-looking names are refused.
const SECRET_OPTION = /token|secret|password|apikey|api_key|credential|^pat$|^jiraPat$|^email$|^jiraEmail$/i;

export function secretOptionsPassed(options: object = {}): string[] {
  return Object.keys(options).filter((k) => SECRET_OPTION.test(k));
}

function prefixSet(list: unknown, name: string): Set<string> | undefined {
  if (list === undefined || list === null) return undefined;
  if (!Array.isArray(list) || !list.every((p) => typeof p === 'string' && /^[A-Za-z][A-Za-z0-9_]*$/.test(p.trim()))) {
    throw new Error(`${name} must be an array of key prefixes, such as ['PROJ']`);
  }
  return new Set((list as string[]).map((p) => p.trim().toUpperCase()));
}

function positive(value: unknown, name: string): number {
  if (!(typeof value === 'number' && Number.isFinite(value) && value > 0)) {
    throw new Error(`${name} must be a positive number of milliseconds, got ${JSON.stringify(value)}`);
  }
  return value;
}

function githubHostFrom(env: Env): string | undefined {
  if (!env.GITHUB_SERVER_URL) return undefined;
  try {
    const host = new URL(env.GITHUB_SERVER_URL).hostname.toLowerCase();
    return host === 'github.com' ? undefined : host;
  } catch {
    return undefined;
  }
}

/** Check options and fill in defaults. Throws at once, so a config typo stops the run at startup. */
export function resolveOptions(
  options: Options & { cwd?: string; githubHost?: string } = {},
  env: Env = process.env,
  { onUnknown }: { onUnknown?: (message: string) => void } = {},
): Config {
  if (options === null || typeof options !== 'object') throw new Error('options must be an object');
  const secrets = secretOptionsPassed(options);
  if (secrets.length) {
    throw new Error(`${secrets.join(', ')} must not be passed as an option: Playwright copies reporter options into other reporters' output. `
      + 'Set JIRA_EMAIL, JIRA_API_TOKEN, JIRA_PAT, LINEAR_API_KEY or GITHUB_TOKEN in the environment instead.');
  }
  const known = (k: string): boolean => k in DEFAULTS || k === 'cwd' || k === 'githubHost';
  const unknown = Object.keys(options).filter((k) => !known(k));
  if (unknown.length) {
    const message = `unknown option${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}`;
    if (onUnknown) onUnknown(message);
    else throw new Error(message);
  }

  // Built up loosely, then checked field by field below.
  const c: Record<string, any> = { ...DEFAULTS };
  for (const [k, v] of Object.entries(options)) if (v !== undefined && known(k)) c[k] = v;

  let failOn = c.failOn;
  if (typeof failOn === 'string') failOn = [failOn];
  if (!Array.isArray(failOn) || !failOn.every((f) => FAIL_ON.includes(f))) {
    throw new Error(`failOn must be a list of ${FAIL_ON.map((f) => `'${f}'`).join(', ')}, got ${JSON.stringify(c.failOn)}`);
  }
  c.failOn = new Set(failOn);

  const allow = c.allowUntracked;
  if (allow === undefined || allow === null) c.allowUntracked = { count: 0, globs: [] };
  else if (typeof allow === 'number' && Number.isInteger(allow) && allow >= 0) c.allowUntracked = { count: allow, globs: [] };
  else if (typeof allow === 'string' || (Array.isArray(allow) && allow.every((g) => typeof g === 'string' && g))) {
    const globs: string[] = ([] as string[]).concat(allow);
    c.allowUntracked = { count: 0, globs: globs.map(globToRegExp), patterns: globs };
  } else {
    throw new Error('allowUntracked must be a number of untracked skips to allow, or a list of globs');
  }

  c.timeout = positive(c.timeout, 'timeout');
  c.totalTimeout = positive(c.totalTimeout, 'totalTimeout');
  if (!(typeof c.cacheTtl === 'number' && c.cacheTtl >= 0)) throw new Error('cacheTtl must be a number of milliseconds, 0 to turn the cache off');
  if (typeof c.outputDir !== 'string' && c.outputDir !== false) throw new Error('outputDir must be a folder name, or false to write no files');
  if (!(Number.isInteger(c.maxLines) && c.maxLines > 0)) throw new Error('maxLines must be a positive whole number');
  if (!Array.isArray(c.annotationTypes) || !c.annotationTypes.every((t) => typeof t === 'string' && t)) {
    throw new Error('annotationTypes must be an array of annotation type names');
  }
  if (c.includeTitles !== undefined && typeof c.includeTitles !== 'boolean') throw new Error('includeTitles must be true or false');
  if (typeof c.failOnBudget !== 'boolean') throw new Error('failOnBudget must be true or false');
  if (c.jiraApiVersion !== 2 && c.jiraApiVersion !== 3) throw new Error('jiraApiVersion must be 2 or 3');

  c.keys = keyContext({
    projects: c.projects,
    ignorePrefixes: c.ignorePrefixes,
    githubRepo: c.githubRepo,
    githubRepoFromEnv: env.GITHUB_REPOSITORY,
    githubHost: options.githubHost || githubHostFrom(env),
  });
  c.githubRepo = c.keys.githubRepo;
  c.linearTeams = prefixSet(c.linearTeams, 'linearTeams');
  c.jiraProjects = prefixSet(c.jiraProjects, 'jiraProjects');
  c.doneStatusSets = normaliseDoneStatuses(c.doneStatuses);
  c.notFixedSet = normaliseNotFixed(c.notFixedResolutions);
  c.cwd = options.cwd || process.cwd();
  if (c.cacheFile === undefined) c.cacheFile = defaultCacheFile(c.cwd);
  return c as Config;
}

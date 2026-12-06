import { keyContext, prefixSet } from './keys';
import { normaliseDoneStatuses, normaliseNotFixed } from './lookup';
import { globToRegExp } from './glob';
import { defaultCacheFile } from './cache';
import { checkApiVersion } from './providers/jira';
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

function secretOptionsPassed(options: object = {}): string[] {
  return Object.keys(options).filter((k) => SECRET_OPTION.test(k));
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

  // Each value is checked before it goes into the Config.
  const o: Record<string, unknown> = { ...DEFAULTS };
  for (const [k, v] of Object.entries(options)) if (v !== undefined && known(k)) o[k] = v;

  const failOn = typeof o.failOn === 'string' ? [o.failOn] : o.failOn;
  if (!Array.isArray(failOn) || !failOn.every((f) => FAIL_ON.includes(f))) {
    throw new Error(`failOn must be a list of ${FAIL_ON.map((f) => `'${f}'`).join(', ')}, got ${JSON.stringify(o.failOn)}`);
  }

  const allow = o.allowUntracked;
  let allowUntracked: Config['allowUntracked'];
  if (allow === undefined || allow === null) allowUntracked = { count: 0, globs: [] };
  else if (typeof allow === 'number' && Number.isInteger(allow) && allow >= 0) allowUntracked = { count: allow, globs: [] };
  else if (typeof allow === 'string' || (Array.isArray(allow) && allow.every((g) => typeof g === 'string' && g))) {
    allowUntracked = { count: 0, globs: ([] as string[]).concat(allow).map(globToRegExp) };
  } else {
    throw new Error('allowUntracked must be a number of untracked skips to allow, or a list of globs');
  }

  const timeout = positive(o.timeout, 'timeout');
  const totalTimeout = positive(o.totalTimeout, 'totalTimeout');
  const { cacheTtl, outputDir, maxLines, annotationTypes, includeTitles, failOnBudget } = o;
  if (!(typeof cacheTtl === 'number' && cacheTtl >= 0)) throw new Error('cacheTtl must be a number of milliseconds, 0 to turn the cache off');
  if (typeof outputDir !== 'string' && outputDir !== false) throw new Error('outputDir must be a folder name, or false to write no files');
  if (!(typeof maxLines === 'number' && Number.isInteger(maxLines) && maxLines > 0)) throw new Error('maxLines must be a positive whole number');
  if (!Array.isArray(annotationTypes) || !annotationTypes.every((t) => typeof t === 'string' && t)) {
    throw new Error('annotationTypes must be an array of annotation type names');
  }
  if (includeTitles !== undefined && typeof includeTitles !== 'boolean') throw new Error('includeTitles must be true or false');
  if (typeof failOnBudget !== 'boolean') throw new Error('failOnBudget must be true or false');
  const jiraApiVersion = checkApiVersion(o.jiraApiVersion);

  // keyContext and the normalisers below check their own inputs and throw.
  const projects = o.projects as string[] | undefined;
  const ignorePrefixes = o.ignorePrefixes as string[] | undefined;
  const keys = keyContext({
    projects,
    ignorePrefixes,
    githubRepo: o.githubRepo as string | undefined,
    githubRepoFromEnv: env.GITHUB_REPOSITORY,
    githubHost: options.githubHost || githubHostFrom(env),
  });
  const cwd = options.cwd || process.cwd();
  const doneStatuses = o.doneStatuses as Options['doneStatuses'];
  const notFixedResolutions = o.notFixedResolutions as string[] | undefined;
  return {
    failOn: new Set(failOn as FailOn[]),
    allowUntracked,
    failOnLookupError: o.failOnLookupError as boolean,
    failOnBudget,
    projects,
    ignorePrefixes,
    linearTeams: prefixSet(o.linearTeams, 'linearTeams'),
    jiraProjects: prefixSet(o.jiraProjects, 'jiraProjects'),
    githubRepo: keys.githubRepo,
    githubHost: options.githubHost,
    doneStatuses,
    notFixedResolutions,
    jiraApiVersion,
    annotationTypes: annotationTypes as string[],
    timeout,
    totalTimeout,
    outputDir,
    cacheFile: o.cacheFile === undefined ? defaultCacheFile(cwd) : o.cacheFile as string,
    cacheTtl,
    stepSummary: o.stepSummary as boolean,
    includeTitles,
    scanSources: o.scanSources as boolean,
    maxLines,
    keys,
    doneStatusSets: normaliseDoneStatuses(doneStatuses),
    notFixedSet: normaliseNotFixed(notFixedResolutions),
    cwd,
  };
}

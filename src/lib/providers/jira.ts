import { LookupError, httpError } from '../http';
import { closed, makeJudge } from '../provider';
import type { Provider, ProviderOptions, RawIssue } from '../provider';
import type { RequestFn } from '../http';
import type { IssueRef } from '../types';
import type { Env } from '../types';
import { errorMessage, isObject } from '../errors';

function isLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** JIRA_BASE_URL without a trailing slash. Messages never repeat the value: it can hold a secret. */
function checkBaseUrl(value: unknown): string {
  let url: URL;
  try {
    url = new URL(String(value).trim());
  } catch {
    throw new Error('JIRA_BASE_URL is not a valid URL');
  }
  if (url.username || url.password) throw new Error('JIRA_BASE_URL must not contain a user name or password');
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('JIRA_BASE_URL must start with https://, or http:// for a server on this machine');
  // Credentials go with every request, so plain http:// is only for a server on this machine.
  if (url.protocol === 'http:' && !isLocalHost(url.hostname)) {
    throw new Error('JIRA_BASE_URL must use https://: credentials are not sent over http:// to another machine');
  }
  if (url.search || url.hash) throw new Error('JIRA_BASE_URL must not have a query string or a fragment');
  return String(value).trim().replace(/\/+$/, '');
}

function credentials(env: Env): string | undefined {
  if (env.JIRA_EMAIL && env.JIRA_API_TOKEN) {
    return `Basic ${Buffer.from(`${env.JIRA_EMAIL}:${env.JIRA_API_TOKEN}`).toString('base64')}`;
  }
  if (env.JIRA_PAT) return `Bearer ${env.JIRA_PAT}`;
  return undefined;
}

const DEFAULT_NOT_FIXED = ["Won't Do", "Won't Fix", 'Duplicate', 'Cannot Reproduce', 'Incomplete', 'Declined', 'Rejected', 'Obsolete'];

// Resolved means status category 'done', what Jira itself shows green, whatever the status is called.
export const judge = makeJudge((raw) => raw.category === 'done', (raw, { notFixedResolutions }) => {
  const resolution = raw.resolution ? String(raw.resolution) : undefined;
  const notFixed = notFixedResolutions || new Set(DEFAULT_NOT_FIXED.map((r) => r.toLowerCase()));
  return closed(resolution, Boolean(resolution && notFixed.has(resolution.toLowerCase())));
});

/** jiraApiVersion as 2 or 3; checked here for both resolveOptions and create. */
export function checkApiVersion(value: unknown): 2 | 3 {
  if (value === undefined) return 2;
  if (value !== 2 && value !== 3) throw new Error('jiraApiVersion must be 2 or 3');
  return value;
}

/** Jira Cloud (email and API token) or Data Center (personal access token), REST v2 or v3. */
export function create(env: Env, options: ProviderOptions = {}): Provider {
  const base = { name: 'jira', label: 'Jira', present: Boolean(env.JIRA_BASE_URL) } as const;
  const unconfigured = (missing: string): Provider => ({ ...base, configured: false, missing });
  if (!env.JIRA_BASE_URL) return unconfigured('set JIRA_BASE_URL, and JIRA_EMAIL with JIRA_API_TOKEN (Cloud) or JIRA_PAT (Data Center)');
  let baseUrl: string;
  try {
    baseUrl = checkBaseUrl(env.JIRA_BASE_URL);
  } catch (err: unknown) {
    return unconfigured(errorMessage(err));
  }
  const authorization = credentials(env);
  if (!authorization) return unconfigured('set JIRA_EMAIL with JIRA_API_TOKEN (Cloud) or JIRA_PAT (Data Center)');
  const version = checkApiVersion(options.jiraApiVersion);
  const urlFor = (ref: IssueRef): string => `${baseUrl}/browse/${ref.key}`;

  const lookup = async (ref: IssueRef, { request }: { request: RequestFn }): Promise<RawIssue> => {
    const label = `Jira ${ref.key}`;
    const res = await request(
      `${baseUrl}/rest/api/${version}/issue/${encodeURIComponent(ref.key as string)}?fields=status,resolution,summary`,
      { headers: { Authorization: authorization }, label },
    );
    const data = isObject(res.data) ? res.data : {};
    if (res.status !== 200) {
      throw httpError(label, res, Array.isArray(data.errorMessages) ? data.errorMessages.join('; ') : '', env);
    }
    const fields = isObject(data.fields) ? data.fields : {};
    const { status, resolution, summary } = fields;
    if (!isObject(status)) throw new LookupError('http', `${label}: the answer has no status field`, { env });
    const category = isObject(status.statusCategory) ? status.statusCategory.key : undefined;
    return {
      status: String(status.name),
      category: category ? String(category) : undefined,
      resolution: isObject(resolution) && resolution.name ? String(resolution.name) : undefined,
      title: summary ? String(summary) : undefined,
      url: urlFor(ref),
    };
  };
  return { ...base, configured: true, identity: baseUrl, urlFor, judge, lookup };
}

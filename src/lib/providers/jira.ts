import { LookupError, httpError } from '../http';
import type { Judged, JudgeOptions, Provider, ProviderOptions, RawIssue } from '../provider';
import type { Env } from '../types';

function isLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** JIRA_BASE_URL without a trailing slash. Messages never repeat the value: it can hold a secret. */
export function checkBaseUrl(value: unknown): string {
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

export const DEFAULT_NOT_FIXED = ["Won't Do", "Won't Fix", 'Duplicate', 'Cannot Reproduce', 'Incomplete', 'Declined', 'Rejected', 'Obsolete'];

// Resolved means status category 'done', what Jira itself shows green, whatever the status is called.
export function judge(raw: RawIssue, { doneStatuses, notFixedResolutions }: JudgeOptions = {}): Judged {
  const status = String(raw.status);
  const resolved = doneStatuses ? doneStatuses.has(status.toLowerCase()) : raw.category === 'done';
  if (!resolved) return { done: false, notFixed: false, resolution: undefined };
  const resolution = raw.resolution ? String(raw.resolution) : undefined;
  const notFixed = (notFixedResolutions || new Set(DEFAULT_NOT_FIXED.map((r) => r.toLowerCase())));
  if (resolution && notFixed.has(resolution.toLowerCase())) return { done: false, notFixed: true, resolution };
  return { done: true, notFixed: false, resolution };
}

/** Jira Cloud (email and API token) or Data Center (personal access token), REST v2 or v3. */
export function create(env: Env, options: ProviderOptions = {}): Provider {
  const provider: Provider = { name: 'jira', label: 'Jira', configured: false, present: Boolean(env.JIRA_BASE_URL) };
  if (!env.JIRA_BASE_URL) {
    provider.missing = 'set JIRA_BASE_URL, and JIRA_EMAIL with JIRA_API_TOKEN (Cloud) or JIRA_PAT (Data Center)';
    return provider;
  }
  let baseUrl: string;
  try {
    baseUrl = checkBaseUrl(env.JIRA_BASE_URL);
  } catch (err: any) {
    provider.missing = err.message;
    return provider;
  }
  const authorization = credentials(env);
  if (!authorization) {
    provider.missing = 'set JIRA_EMAIL with JIRA_API_TOKEN (Cloud) or JIRA_PAT (Data Center)';
    return provider;
  }
  const version = options.jiraApiVersion === undefined ? 2 : Number(options.jiraApiVersion);
  if (version !== 2 && version !== 3) throw new Error('jiraApiVersion must be 2 or 3');

  provider.configured = true;
  provider.identity = baseUrl;
  provider.urlFor = (ref) => `${baseUrl}/browse/${ref.key}`;
  provider.judge = judge;
  provider.lookup = async (ref, { request }) => {
    const label = `Jira ${ref.key}`;
    const res = await request(
      `${baseUrl}/rest/api/${version}/issue/${encodeURIComponent(ref.key as string)}?fields=status,resolution,summary`,
      { headers: { Authorization: authorization }, label },
    );
    if (res.status !== 200) {
      const d = res.data && typeof res.data === 'object' ? [...(res.data.errorMessages || [])].join('; ') : '';
      throw httpError(label, res, d, env);
    }
    const fields = (res.data && res.data.fields) || {};
    if (!fields.status) throw new LookupError('http', `${label}: the answer has no status field`, { env });
    return {
      status: String(fields.status.name),
      category: fields.status.statusCategory && fields.status.statusCategory.key ? String(fields.status.statusCategory.key) : undefined,
      resolution: fields.resolution && fields.resolution.name ? String(fields.resolution.name) : undefined,
      title: fields.summary ? String(fields.summary) : undefined,
      url: provider.urlFor!(ref),
    };
  };
  return provider;
}

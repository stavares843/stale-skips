import { LookupError, httpError } from '../http';
import type { Judged, JudgeOptions, Provider, ProviderOptions, RawIssue } from '../provider';
import type { Env } from '../types';

export const DEFAULT_API = 'https://api.github.com';

// Closed as completed or merged is a fix; not_planned, duplicate or closed unmerged is not.
const NOT_FIXED_REASONS = new Set(['not_planned', 'duplicate']);

export function judge(raw: RawIssue, { doneStatuses }: JudgeOptions = {}): Judged {
  const status = String(raw.status);
  const resolved = doneStatuses ? doneStatuses.has(status.toLowerCase()) : status === 'closed';
  if (!resolved) return { done: false, notFixed: false, resolution: undefined };
  if (raw.pullRequest) {
    return raw.merged
      ? { done: true, notFixed: false, resolution: 'merged' }
      : { done: false, notFixed: true, resolution: 'closed-unmerged' };
  }
  const resolution = raw.stateReason ? String(raw.stateReason) : status === 'closed' ? 'closed' : undefined;
  if (resolution && NOT_FIXED_REASONS.has(resolution)) return { done: false, notFixed: true, resolution };
  return { done: true, notFixed: false, resolution };
}

/** GitHub Issues over REST. GITHUB_TOKEN is optional; GITHUB_API_URL serves Enterprise. */
export function create(env: Env, options: ProviderOptions = {}): Provider {
  const api = String(env.GITHUB_API_URL || DEFAULT_API).replace(/\/+$/, '');
  // A reference on another web host cannot be looked up through this API.
  const keys = options.keys || {};
  const webHost = String(options.githubHost || keys.githubHost || 'github.com').toLowerCase();
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'stale-skips',
  };
  if (env.GITHUB_TOKEN) headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
  const provider: Provider = { name: 'github', label: 'GitHub', configured: true, identity: api, webHost };
  provider.urlFor = (ref) => (ref.repo ? `https://${ref.host || webHost}/${ref.repo}/issues/${ref.number}` : undefined);
  provider.judge = judge;
  provider.lookup = async (ref, { request }) => {
    if (!ref.repo) {
      throw new LookupError('invalid', `#${ref.number}: no repository; write owner/repo#${ref.number}, set githubRepo, or run where GITHUB_REPOSITORY is set`, { env });
    }
    const label = `GitHub ${ref.repo}#${ref.number}`;
    if (ref.host && ref.host !== webHost) {
      throw new LookupError('other_host', `${label}: on ${ref.host}, but the GitHub API in use answers for ${webHost}`, { env });
    }
    const res = await request(`${api}/repos/${ref.repo}/issues/${ref.number}`, { headers, label });
    if (res.status !== 200) {
      // 429, or 403 with an exhausted quota, retry-after or a secondary limit: the whole API refuses.
      const remaining = res.headers && res.headers.get('x-ratelimit-remaining');
      const retryAfter = res.headers && res.headers.get('retry-after');
      const message = res.data && typeof res.data.message === 'string' ? res.data.message : '';
      if (res.status === 429 || (res.status === 403 && (remaining === '0' || retryAfter || /secondary rate limit/i.test(message)))) {
        throw new LookupError('http', `${label}: rate limited (HTTP ${res.status})`, { status: 429, env });
      }
      throw httpError(label, res, res.data && res.data.message, env);
    }
    const issue = res.data || {};
    const pr = issue.pull_request && typeof issue.pull_request === 'object' ? issue.pull_request : undefined;
    return {
      status: String(issue.state || 'unknown'),
      stateReason: issue.state_reason ? String(issue.state_reason) : undefined,
      ...(pr ? { pullRequest: true, merged: Boolean(pr.merged_at) } : {}),
      title: issue.title ? String(issue.title) : undefined,
      url: issue.html_url ? String(issue.html_url) : provider.urlFor!(ref),
    };
  };
  return provider;
}

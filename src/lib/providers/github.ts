import { LookupError, httpError } from '../http';
import { closed, makeJudge } from '../provider';
import type { Provider, ProviderOptions, RawIssue } from '../provider';
import type { RequestFn } from '../http';
import { isObject } from '../errors';
import type { Env, IssueRef } from '../types';

const DEFAULT_API = 'https://api.github.com';

// Closed as completed or merged is a fix; not_planned, duplicate or closed unmerged is not.
const NOT_FIXED_REASONS = new Set(['not_planned', 'duplicate']);

export const judge = makeJudge((raw) => raw.status === 'closed', (raw) => {
  if (raw.pullRequest) return raw.merged ? closed('merged', false) : closed('closed-unmerged', true);
  const resolution = raw.stateReason ? String(raw.stateReason) : raw.status === 'closed' ? 'closed' : undefined;
  return closed(resolution, Boolean(resolution && NOT_FIXED_REASONS.has(resolution)));
});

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
  const urlFor = (ref: IssueRef): string | undefined => (ref.repo ? `https://${ref.host || webHost}/${ref.repo}/issues/${ref.number}` : undefined);
  const lookup = async (ref: IssueRef, { request }: { request: RequestFn }): Promise<RawIssue> => {
    if (!ref.repo) {
      throw new LookupError('invalid', `#${ref.number}: no repository; write owner/repo#${ref.number}, set githubRepo, or run where GITHUB_REPOSITORY is set`, { env });
    }
    const label = `GitHub ${ref.repo}#${ref.number}`;
    if (ref.host && ref.host !== webHost) {
      throw new LookupError('other_host', `${label}: on ${ref.host}, but the GitHub API in use answers for ${webHost}`, { env });
    }
    const res = await request(`${api}/repos/${ref.repo}/issues/${ref.number}`, { headers, label });
    const issue = isObject(res.data) ? res.data : {};
    if (res.status !== 200) {
      // 429, or 403 with an exhausted quota, retry-after or a secondary limit: the whole API refuses.
      const remaining = res.headers && res.headers.get('x-ratelimit-remaining');
      const retryAfter = res.headers && res.headers.get('retry-after');
      const message = typeof issue.message === 'string' ? issue.message : '';
      if (res.status === 429 || (res.status === 403 && (remaining === '0' || retryAfter || /secondary rate limit/i.test(message)))) {
        throw new LookupError('http', `${label}: rate limited (HTTP ${res.status})`, { status: 429, env });
      }
      throw httpError(label, res, issue.message, env);
    }
    const pr = isObject(issue.pull_request) ? issue.pull_request : undefined;
    return {
      status: String(issue.state || 'unknown'),
      stateReason: issue.state_reason ? String(issue.state_reason) : undefined,
      ...(pr ? { pullRequest: true, merged: Boolean(pr.merged_at) } : {}),
      title: issue.title ? String(issue.title) : undefined,
      url: issue.html_url ? String(issue.html_url) : urlFor(ref),
    };
  };
  return { name: 'github', label: 'GitHub', configured: true, identity: api, urlFor, judge, lookup };
}

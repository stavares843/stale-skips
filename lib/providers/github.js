'use strict';

const { LookupError, httpError } = require('../http');

const DEFAULT_API = 'https://api.github.com';

/**
 * GitHub Issues, through the REST API. GITHUB_TOKEN is optional: without it
 * public repositories still work, at a much lower rate limit. GITHUB_API_URL
 * (set by GitHub Actions, also on GitHub Enterprise Server) overrides the API.
 *
 * An issue is resolved when it is closed. Closed as completed is a fix;
 * closed as not_planned or duplicate is not, and the skip needs a decision.
 * The issues API also answers for pull requests: a merged pull request is
 * done (resolution 'merged'), one closed without merging is not fixed
 * (resolution 'closed-unmerged'). lookup() returns the raw facts, judge()
 * decides.
 */
const NOT_FIXED_REASONS = new Set(['not_planned', 'duplicate']);

function judge(raw, { doneStatuses } = {}) {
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

function create(env, options = {}) {
  const api = String(env.GITHUB_API_URL || DEFAULT_API).replace(/\/+$/, '');
  // The web host the API answers for: github.com, or the GitHub Enterprise
  // host from githubHost or GITHUB_SERVER_URL. A reference on another host
  // cannot be looked up through this API and is reported as such.
  const keys = options.keys || {};
  const webHost = String(options.githubHost || keys.githubHost || 'github.com').toLowerCase();
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'stale-skips',
  };
  if (env.GITHUB_TOKEN) headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
  const provider = { name: 'github', label: 'GitHub', configured: true, identity: api, webHost };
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
      // GitHub answers a rate limit with 429, or with 403 and either an
      // exhausted x-ratelimit-remaining, a retry-after header or a
      // "secondary rate limit" message. All of them mean the API as a whole
      // is refusing, so they are reported as 429 and stop further calls.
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
      url: issue.html_url ? String(issue.html_url) : provider.urlFor(ref),
    };
  };
  return provider;
}

module.exports = { create, judge, DEFAULT_API };

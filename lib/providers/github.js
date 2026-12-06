'use strict';

const { LookupError, httpError } = require('../http');

const DEFAULT_API = 'https://api.github.com';

/**
 * GitHub Issues, through the REST API. GITHUB_TOKEN is optional: without it
 * public repositories still work, at a much lower rate limit. GITHUB_API_URL
 * (set by GitHub Actions, also on GitHub Enterprise Server) overrides the API.
 *
 * An issue is done when it is closed. Its state_reason is reported as the
 * resolution, so "completed" and "not_planned" are told apart.
 */
function create(env) {
  const api = String(env.GITHUB_API_URL || DEFAULT_API).replace(/\/+$/, '');
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'stale-skips',
  };
  if (env.GITHUB_TOKEN) headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
  const provider = { name: 'github', label: 'GitHub', configured: true, identity: api };
  provider.lookup = async (ref, { request, doneStatuses }) => {
    if (!ref.repo) {
      throw new LookupError('invalid', `#${ref.number}: no repository; write owner/repo#${ref.number}, set githubRepo, or run where GITHUB_REPOSITORY is set`);
    }
    const label = `GitHub ${ref.repo}#${ref.number}`;
    const res = await request(`${api}/repos/${ref.repo}/issues/${ref.number}`, { headers, label });
    if (res.status !== 200) {
      const remaining = res.headers && res.headers.get('x-ratelimit-remaining');
      if (res.status === 429 || (res.status === 403 && remaining === '0')) {
        throw new LookupError('http', `${label}: rate limited (HTTP ${res.status})`, { status: 429 });
      }
      throw httpError(label, res, res.data && res.data.message);
    }
    const issue = res.data || {};
    const status = String(issue.state || 'unknown');
    const done = doneStatuses ? doneStatuses.has(status.toLowerCase()) : status === 'closed';
    return {
      status,
      done,
      resolution: done && status === 'closed' ? String(issue.state_reason || 'closed') : undefined,
      title: issue.title ? String(issue.title) : undefined,
      url: issue.html_url ? String(issue.html_url) : `https://github.com/${ref.repo}/issues/${ref.number}`,
    };
  };
  return provider;
}

module.exports = { create, DEFAULT_API };

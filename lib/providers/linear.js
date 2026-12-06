'use strict';

const crypto = require('node:crypto');
const { LookupError, httpError } = require('../http');

const DEFAULT_URL = 'https://api.linear.app/graphql';

const QUERY = 'query StaleSkipsIssue($id: String!) { issue(id: $id) { identifier title url state { name type } } }';

/**
 * Linear, through its GraphQL API. LINEAR_API_KEY is a personal API key (sent
 * as is) or an OAuth token (sent as "Bearer ..." when it starts with that).
 * LINEAR_API_URL overrides the endpoint.
 *
 * An issue is resolved when its workflow state type is 'completed' or
 * 'canceled'. Completed is a fix; canceled is closed without one, and the
 * skip needs a decision. lookup() returns the raw facts, judge() decides.
 */
function judge(raw, { doneStatuses } = {}) {
  const status = String(raw.status);
  const resolved = doneStatuses ? doneStatuses.has(status.toLowerCase()) : raw.type === 'completed' || raw.type === 'canceled';
  if (!resolved) return { done: false, notFixed: false, resolution: undefined };
  const resolution = raw.type === 'completed' || raw.type === 'canceled' ? raw.type : undefined;
  if (raw.type === 'canceled') return { done: false, notFixed: true, resolution };
  return { done: true, notFixed: false, resolution };
}

function create(env) {
  const provider = { name: 'linear', label: 'Linear', configured: false };
  if (!env.LINEAR_API_KEY) {
    provider.missing = 'set LINEAR_API_KEY';
    return provider;
  }
  const endpoint = env.LINEAR_API_URL || DEFAULT_URL;
  const key = env.LINEAR_API_KEY;
  provider.configured = true;
  // Two workspaces share the endpoint and their keys (ENG-1) can clash, so
  // the cache identity includes a hash of the API key, never the key itself.
  provider.identity = `${endpoint}#${crypto.createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
  provider.judge = judge;
  provider.lookup = async (ref, { request }) => {
    const label = `Linear ${ref.key}`;
    const res = await request(endpoint, {
      method: 'POST',
      headers: { Authorization: key },
      json: { query: QUERY, variables: { id: ref.key } },
      label,
    });
    const errors = (res.data && Array.isArray(res.data.errors) && res.data.errors) || [];
    const messages = errors.map((e) => e && e.message).filter(Boolean).join('; ');
    const issue = res.data && res.data.data && res.data.data.issue;
    // Linear's rate limit answer: HTTP 429 with errors[].extensions.code
    // RATELIMITED (checked against https://linear.app/developers/rate-limiting
    // in December 2026; older answers used HTTP 400 with the same code, so
    // the code is what counts). Reported as 429 so it stops further calls.
    if (res.status === 429 || errors.some((e) => e && e.extensions && e.extensions.code === 'RATELIMITED')) {
      throw new LookupError('http', `${label}: rate limited (HTTP ${res.status})${messages ? `: ${messages}` : ''}`, { status: 429, env });
    }
    if (!issue) {
      if (res.status === 401 || res.status === 403 || errors.some((e) => /auth/i.test(`${e.message} ${e.extensions && e.extensions.type}`))) {
        throw new LookupError('no_access', `${label}: ${messages || `HTTP ${res.status}`}`, { status: res.status, env });
      }
      if (/not found/i.test(messages) || (res.status === 200 && res.data && res.data.data && res.data.data.issue === null)) {
        throw new LookupError('not_found', `${label}: ${messages || 'no such issue'}`, { status: res.status, env });
      }
      if (res.status !== 200) throw httpError(label, res, messages, env);
      throw new LookupError('http', `${label}: ${messages || 'the answer has no issue'}`, { env });
    }
    const state = issue.state || {};
    return {
      status: String(state.name || state.type || 'unknown'),
      type: state.type ? String(state.type) : undefined,
      title: issue.title ? String(issue.title) : undefined,
      url: issue.url ? String(issue.url) : undefined,
    };
  };
  return provider;
}

module.exports = { create, judge, DEFAULT_URL };

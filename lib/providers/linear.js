'use strict';

const { LookupError, httpError } = require('../http');

const DEFAULT_URL = 'https://api.linear.app/graphql';

const QUERY = 'query StaleSkipsIssue($id: String!) { issue(id: $id) { identifier title url state { name type } } }';

/**
 * Linear, through its GraphQL API. LINEAR_API_KEY is a personal API key (sent
 * as is) or an OAuth token (sent as "Bearer ..." when it starts with that).
 * LINEAR_API_URL overrides the endpoint.
 *
 * An issue is done when its workflow state type is 'completed' or
 * 'canceled'; the two are reported as different resolutions.
 */
function create(env) {
  const provider = { name: 'linear', label: 'Linear', configured: false };
  if (!env.LINEAR_API_KEY) {
    provider.missing = 'set LINEAR_API_KEY';
    return provider;
  }
  const endpoint = env.LINEAR_API_URL || DEFAULT_URL;
  const key = env.LINEAR_API_KEY;
  provider.configured = true;
  provider.identity = endpoint;
  provider.lookup = async (ref, { request, doneStatuses }) => {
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
    if (!issue) {
      if (res.status === 401 || res.status === 403 || errors.some((e) => /auth/i.test(`${e.message} ${e.extensions && e.extensions.type}`))) {
        throw new LookupError('no_access', `${label}: ${messages || `HTTP ${res.status}`}`, { status: res.status });
      }
      if (/not found/i.test(messages) || (res.status === 200 && res.data && res.data.data && res.data.data.issue === null)) {
        throw new LookupError('not_found', `${label}: ${messages || 'no such issue'}`, { status: res.status });
      }
      if (res.status !== 200) throw httpError(label, res, messages);
      throw new LookupError('http', `${label}: ${messages || 'the answer has no issue'}`);
    }
    const state = issue.state || {};
    const status = String(state.name || state.type || 'unknown');
    const done = doneStatuses ? doneStatuses.has(status.toLowerCase()) : state.type === 'completed' || state.type === 'canceled';
    return {
      status,
      done,
      resolution: done && (state.type === 'completed' || state.type === 'canceled') ? state.type : undefined,
      title: issue.title ? String(issue.title) : undefined,
      url: issue.url ? String(issue.url) : undefined,
    };
  };
  return provider;
}

module.exports = { create, DEFAULT_URL };

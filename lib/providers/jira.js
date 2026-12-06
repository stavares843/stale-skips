'use strict';

const { LookupError, httpError } = require('../http');

/**
 * Validate JIRA_BASE_URL and return it without a trailing slash. Messages
 * never repeat the value, because a malformed value can hold a secret.
 */
function checkBaseUrl(value) {
  let url;
  try {
    url = new URL(String(value).trim());
  } catch {
    throw new Error('JIRA_BASE_URL is not a valid URL');
  }
  if (url.username || url.password) throw new Error('JIRA_BASE_URL must not contain a user name or password');
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('JIRA_BASE_URL must start with https://');
  if (url.search || url.hash) throw new Error('JIRA_BASE_URL must not have a query string or a fragment');
  return String(value).trim().replace(/\/+$/, '');
}

function credentials(env) {
  if (env.JIRA_EMAIL && env.JIRA_API_TOKEN) {
    return `Basic ${Buffer.from(`${env.JIRA_EMAIL}:${env.JIRA_API_TOKEN}`).toString('base64')}`;
  }
  if (env.JIRA_PAT) return `Bearer ${env.JIRA_PAT}`;
  return undefined;
}

/**
 * Jira Cloud (email and API token, Basic auth) or Server and Data Center
 * (personal access token, Bearer auth), REST API v2 or v3.
 *
 * An issue is done when its status category is 'done', which is what Jira
 * itself uses for the green "Done" lozenge, whatever the status is called.
 * doneStatuses replaces that with a list of status names.
 */
function create(env, options = {}) {
  const provider = { name: 'jira', label: 'Jira', configured: false };
  if (!env.JIRA_BASE_URL) {
    provider.missing = 'set JIRA_BASE_URL, and JIRA_EMAIL with JIRA_API_TOKEN (Cloud) or JIRA_PAT (Data Center)';
    return provider;
  }
  let baseUrl;
  try {
    baseUrl = checkBaseUrl(env.JIRA_BASE_URL);
  } catch (err) {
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
  provider.lookup = async (ref, { request, doneStatuses }) => {
    const label = `Jira ${ref.key}`;
    const res = await request(
      `${baseUrl}/rest/api/${version}/issue/${encodeURIComponent(ref.key)}?fields=status,resolution,summary`,
      { headers: { Authorization: authorization }, label },
    );
    if (res.status !== 200) {
      const d = res.data && typeof res.data === 'object' ? [...(res.data.errorMessages || [])].join('; ') : '';
      throw httpError(label, res, d);
    }
    const fields = (res.data && res.data.fields) || {};
    if (!fields.status) throw new LookupError('http', `${label}: the answer has no status field`);
    const status = String(fields.status.name);
    const category = fields.status.statusCategory && fields.status.statusCategory.key;
    const done = doneStatuses ? doneStatuses.has(status.toLowerCase()) : category === 'done';
    return {
      status,
      done,
      resolution: done && fields.resolution && fields.resolution.name ? String(fields.resolution.name) : undefined,
      title: fields.summary ? String(fields.summary) : undefined,
      url: provider.urlFor(ref),
    };
  };
  return provider;
}

module.exports = { create, checkBaseUrl };

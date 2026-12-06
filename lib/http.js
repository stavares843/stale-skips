'use strict';

const { mask } = require('./mask');

/**
 * Why a lookup did not produce a status.
 *   not_found       the issue does not exist (or is hidden from this account)
 *   no_access       401 or 403
 *   not_configured  no credentials or base URL for the provider
 *   invalid         the reference cannot be looked up (a #123 with no repository)
 *   other_host      a GitHub reference on a host the configured API does not serve
 *   http            any other HTTP error
 *   network         connection refused, DNS failure and the like
 *   timeout         no answer within the per-request timeout
 *   budget          the run's total time budget was used up
 *   not_sent        not tried, because an earlier call to the same provider failed
 */
class LookupError extends Error {
  // env: the environment whose credentials are masked out of the message;
  // the one the providers were created with, so an injected env counts.
  constructor(kind, message, { status, env = process.env } = {}) {
    super(mask(message, env));
    this.name = 'LookupError';
    this.kind = kind;
    this.status = status;
  }
}

/**
 * One HTTP request with a timeout. Returns { status, headers, data, text }
 * for any HTTP answer; throws LookupError when there is no answer.
 */
async function request(url, { method = 'GET', headers = {}, json, timeout = 10_000, label = 'request', env = process.env } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const init = { method, headers: { Accept: 'application/json', ...headers }, signal: controller.signal };
  if (json !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(json);
  }
  let res;
  let text;
  try {
    res = await fetch(url, init);
    text = await res.text();
  } catch (err) {
    if (controller.signal.aborted) throw new LookupError('timeout', `${label}: no answer within ${timeout}ms`, { env });
    const detail = err && err.cause ? `${err.message} (${err.cause.code || err.cause.message})` : String(err && err.message);
    throw new LookupError('network', `${label}: ${detail}`, { env });
  } finally {
    clearTimeout(timer);
  }
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = undefined;
  }
  return { status: res.status, headers: res.headers, data, text };
}

/** A LookupError for a 4xx answer that the provider did not handle itself. */
function httpError(label, res, detail, env = process.env) {
  const kind = res.status === 401 || res.status === 403 ? 'no_access' : res.status === 404 || res.status === 410 ? 'not_found' : 'http';
  const extra = detail ? `: ${String(detail).slice(0, 200)}` : '';
  return new LookupError(kind, `${label}: HTTP ${res.status}${extra}`, { status: res.status, env });
}

module.exports = { LookupError, request, httpError };

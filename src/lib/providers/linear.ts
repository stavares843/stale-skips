import crypto = require('node:crypto');
import { LookupError, httpError } from '../http';
import { closed, makeJudge } from '../provider';
import type { Provider, RawIssue } from '../provider';
import type { RequestFn } from '../http';
import { isObject } from '../errors';
import type { Env, IssueRef } from '../types';

const DEFAULT_URL = 'https://api.linear.app/graphql';

/** One entry of a GraphQL errors array, as Linear sends it. */
interface GraphQLError {
  message?: string;
  extensions?: { code?: string; type?: string };
}

function graphqlErrors(value: unknown): GraphQLError[] {
  if (!Array.isArray(value)) return [];
  const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
  return value.filter(isObject).map((e) => ({
    message: text(e.message),
    extensions: isObject(e.extensions) ? { code: text(e.extensions.code), type: text(e.extensions.type) } : undefined,
  }));
}

const QUERY = 'query StaleSkipsIssue($id: String!) { issue(id: $id) { identifier title url state { name type } } }';

// Completed is a fix; canceled is closed without one and needs a decision.
const closedType = (raw: RawIssue): boolean => raw.type === 'completed' || raw.type === 'canceled';
export const judge = makeJudge(closedType, (raw) => closed(closedType(raw) ? raw.type : undefined, raw.type === 'canceled'));

/** Linear over GraphQL. LINEAR_API_KEY is sent as is; LINEAR_API_URL overrides the endpoint. */
export function create(env: Env, _options?: unknown): Provider {
  if (!env.LINEAR_API_KEY) return { name: 'linear', label: 'Linear', configured: false, missing: 'set LINEAR_API_KEY' };
  const endpoint = env.LINEAR_API_URL || DEFAULT_URL;
  const key = env.LINEAR_API_KEY;
  // Workspaces share the endpoint and their keys can clash: identity holds a hash of the key, never the key.
  const identity = `${endpoint}#${crypto.createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
  const lookup = async (ref: IssueRef, { request }: { request: RequestFn }): Promise<RawIssue> => {
    const label = `Linear ${ref.key}`;
    const res = await request(endpoint, {
      method: 'POST',
      headers: { Authorization: key },
      json: { query: QUERY, variables: { id: ref.key } },
      label,
    });
    const body = isObject(res.data) ? res.data : {};
    const errors = graphqlErrors(body.errors);
    const messages = errors.map((e) => e.message).filter(Boolean).join('; ');
    const answer = isObject(body.data) ? body.data : undefined;
    const issue = answer && isObject(answer.issue) ? answer.issue : undefined;
    // RATELIMITED is the signal, under HTTP 429 or the older 400; it stops further calls.
    if (res.status === 429 || errors.some((e) => e.extensions && e.extensions.code === 'RATELIMITED')) {
      throw new LookupError('http', `${label}: rate limited (HTTP ${res.status})${messages ? `: ${messages}` : ''}`, { status: 429, env });
    }
    if (!issue) {
      if (res.status === 401 || res.status === 403 || errors.some((e) => /auth/i.test(`${e.message} ${e.extensions && e.extensions.type}`))) {
        throw new LookupError('no_access', `${label}: ${messages || `HTTP ${res.status}`}`, { status: res.status, env });
      }
      if (/not found/i.test(messages) || (res.status === 200 && answer && answer.issue === null)) {
        throw new LookupError('not_found', `${label}: ${messages || 'no such issue'}`, { status: res.status, env });
      }
      if (res.status !== 200) throw httpError(label, res, messages, env);
      throw new LookupError('http', `${label}: ${messages || 'the answer has no issue'}`, { env });
    }
    const state = isObject(issue.state) ? issue.state : {};
    return {
      status: String(state.name || state.type || 'unknown'),
      type: state.type ? String(state.type) : undefined,
      title: issue.title ? String(issue.title) : undefined,
      url: issue.url ? String(issue.url) : undefined,
    };
  };
  return { name: 'linear', label: 'Linear', configured: true, identity, judge, lookup };
}

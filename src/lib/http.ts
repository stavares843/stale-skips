import { mask } from './mask';
import type { Env, ErrorKind } from './types';
import { errorCode, errorMessage } from './errors';

/** Why a lookup did not produce a status; kind is one of Issue['error']['kind']. */
export class LookupError extends Error {
  kind: ErrorKind;
  status: number | undefined;

  // env is the one the providers were created with, so an injected env is masked too.
  constructor(kind: ErrorKind, message: string, { status, env = process.env }: { status?: number; env?: Env } = {}) {
    super(mask(message, env));
    this.name = 'LookupError';
    this.kind = kind;
    this.status = status;
  }
}

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  json?: unknown;
  timeout?: number;
  label?: string;
  env?: Env;
}

export interface HttpResponse {
  status: number;
  headers: { get(name: string): string | null };
  /** Parsed JSON body: null when empty, undefined when not JSON. Each provider narrows it. */
  data: unknown;
  text: string;
}

export type RequestFn = (url: string, init?: RequestOptions) => Promise<HttpResponse>;

/** One HTTP request with a timeout. Throws LookupError only when there is no answer. */
export async function request(
  url: string,
  { method = 'GET', headers = {}, json, timeout = 10_000, label = 'request', env = process.env }: RequestOptions = {},
): Promise<HttpResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const init: { method: string; headers: Record<string, string>; signal: AbortSignal; body?: string } = {
    method,
    headers: { Accept: 'application/json', ...headers },
    signal: controller.signal,
  };
  if (json !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(json);
  }
  let res: Response;
  let text: string;
  try {
    res = await fetch(url, init);
    text = await res.text();
  } catch (err: unknown) {
    if (controller.signal.aborted) throw new LookupError('timeout', `${label}: no answer within ${timeout}ms`, { env });
    const cause = err instanceof Error ? err.cause : undefined;
    const detail = cause ? `${errorMessage(err)} (${errorCode(cause) || errorMessage(cause)})` : errorMessage(err);
    throw new LookupError('network', `${label}: ${detail}`, { env });
  } finally {
    clearTimeout(timer);
  }
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = undefined;
  }
  return { status: res.status, headers: res.headers, data, text };
}

/** A LookupError for a 4xx answer that the provider did not handle itself. */
export function httpError(label: string, res: { status: number }, detail?: unknown, env: Env = process.env): LookupError {
  const kind = res.status === 401 || res.status === 403 ? 'no_access' : res.status === 404 || res.status === 410 ? 'not_found' : 'http';
  const extra = detail ? `: ${String(detail).slice(0, 200)}` : '';
  return new LookupError(kind, `${label}: HTTP ${res.status}${extra}`, { status: res.status, env });
}

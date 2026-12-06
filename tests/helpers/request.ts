import { request } from '../../dist/lib/http';
import type { RequestOptions } from '../../dist/lib/http';

/** The lookup context a provider gets, with a short timeout for tests. */
export const ctx = { request: (url: string, init?: RequestOptions) => request(url, { ...init, timeout: 2000 }) };

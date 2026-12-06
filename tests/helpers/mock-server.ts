import http = require('node:http');
import type test = require('node:test');

export interface MockRequest {
  method: string | undefined;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface MockAnswer {
  status: number;
  json?: unknown;
  headers?: Record<string, string>;
  delay?: number;
}

export interface Mock {
  url: string;
  requests: MockRequest[];
  close(): Promise<void>;
}

/** A local HTTP server that records every request, closed when the test ends. Nothing leaves the machine. */
export async function startMock(t: test.TestContext, handler: (req: MockRequest) => MockAnswer | undefined | void | Promise<MockAnswer | undefined | void>): Promise<Mock> {
  const requests: MockRequest[] = [];
  const sockets = new Set<http.Socket>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url as string, 'http://localhost');
      const record: MockRequest = { method: req.method, path: url.pathname, query: url.searchParams, headers: req.headers, body };
      requests.push(record);
      let answer: MockAnswer;
      try {
        answer = (await handler(record)) || { status: 404, json: { message: 'no route' } };
      } catch (err) {
        answer = { status: 500, json: { message: String(err) } };
      }
      const send = (): void => {
        if (res.destroyed) return;
        res.writeHead(answer.status, { 'Content-Type': 'application/json', ...(answer.headers || {}) });
        res.end(answer.json === undefined ? undefined : JSON.stringify(answer.json));
      };
      if (answer.delay) setTimeout(send, answer.delay);
      else send();
    });
  });
  server.on('connection', (s: http.Socket) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const mock: Mock = {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    }),
  };
  t.after(() => mock.close());
  return mock;
}

/** Jira issue fields: a status in a category, and a summary. */
export function jiraFields(status: string, category: string, summary?: string): object {
  return { ...(summary === undefined ? {} : { summary }), status: { name: status, statusCategory: { key: category } } };
}

/**
 * A mock Jira serving /rest/api/2|3/issue/KEY from table (fields by key, or a function of the key);
 * an unknown key is a 404. special answers first, for auth and permission cases.
 */
export function mockJira(
  t: test.TestContext,
  table: Record<string, object> | ((key: string) => object | undefined),
  special?: (req: MockRequest, key: string) => MockAnswer | undefined,
): Promise<Mock> {
  return startMock(t, (req) => {
    const m = req.path.match(/^\/rest\/api\/(2|3)\/issue\/([^/]+)$/);
    if (!m) return { status: 404, json: {} };
    const key = decodeURIComponent(m[2]);
    const answer = special && special(req, key);
    if (answer) return answer;
    const fields = typeof table === 'function' ? table(key) : table[key];
    if (!fields) return { status: 404, json: { errorMessages: ['Issue does not exist or you do not have permission to see it.'] } };
    return { status: 200, json: { key, fields } };
  });
}

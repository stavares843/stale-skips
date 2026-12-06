import http = require('node:http');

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

/** A local HTTP server for provider tests that records every request. Nothing leaves the machine. */
export async function startMock(handler: (req: MockRequest) => MockAnswer | undefined | void | Promise<MockAnswer | undefined | void>): Promise<Mock> {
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
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    }),
  };
}

/** A URL on this machine where nothing is listening. */
export async function deadUrl(): Promise<string> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

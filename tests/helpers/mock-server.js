'use strict';

const http = require('node:http');

/**
 * A local HTTP server for provider tests. handler(req, body, url) returns
 * { status, json, headers, delay } or a promise of one. Every request is
 * recorded. Nothing leaves the machine.
 */
async function startMock(handler) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url, 'http://localhost');
      const record = { method: req.method, path: url.pathname, query: url.searchParams, headers: req.headers, body };
      requests.push(record);
      let answer;
      try {
        answer = (await handler(record)) || { status: 404, json: { message: 'no route' } };
      } catch (err) {
        answer = { status: 500, json: { message: String(err) } };
      }
      const send = () => {
        if (res.destroyed) return;
        res.writeHead(answer.status, { 'Content-Type': 'application/json', ...(answer.headers || {}) });
        res.end(answer.json === undefined ? undefined : JSON.stringify(answer.json));
      };
      if (answer.delay) setTimeout(send, answer.delay);
      else send();
    });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    }),
  };
}

/** A URL on this machine where nothing is listening. */
async function deadUrl() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return `http://127.0.0.1:${port}`;
}

module.exports = { startMock, deadUrl };

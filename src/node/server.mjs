import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { makeDemoCapture } from './demo.mjs';
import { openBrowser } from './browser.mjs';

const html = 'text/html; charset=utf-8';
const js = 'text/javascript; charset=utf-8';
const assets = new Map([
  ['/', [html, './workbench/index.html']],
  ['/styles.css', ['text/css; charset=utf-8', './workbench/styles.css']],
  ['/workbench/styles.css', ['text/css; charset=utf-8', './workbench/styles.css']],
  ['/workbench/view.mjs', [js, './workbench/view.mjs']],
  ['/workbench/worker.mjs', [js, './workbench/worker.mjs']],
  ['/workbench/engine.mjs', [js, './workbench/engine.mjs']],
  ...['bytes', 'contracts', 'database', 'wal'].map(name => ['/core/' + name + '.mjs', [js, '../core/' + name + '.mjs']]),
  ...['analysis/scan', 'analysis/revisions', 'export/plan', 'export/emit'].map(name => ['/' + name + '.mjs', [js, '../' + name + '.mjs']]),
]);

const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; style-src 'self'; script-src 'self'; worker-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
};

export async function startServer({ port = 0, demo = false, browser = demo, launch = openBrowser, onListening = () => {}, signal } = {}) {
  signal?.throwIfAborted();
  const content = new Map();
  await Promise.all([...assets].map(async ([route, [type, path]]) => {
    try {
      content.set(route, [type, await readFile(new URL(path, import.meta.url))]);
    } catch (error) {
      if (error.code !== 'ENOENT' || !/^\/(analysis|export)\//.test(route)) throw error;
    }
  }));
  const json = 'application/json; charset=utf-8';
  content.set('/capture/runtime.json', [json, JSON.stringify([...content.keys()].filter(route => /^\/(analysis|export)\//.test(route)))]);
  if (demo) {
    const { database, wal, ...metadata } = await makeDemoCapture();
    content.set('/capture/queue.sqlite', ['application/octet-stream', database]);
    content.set('/capture/queue.sqlite-wal', ['application/octet-stream', wal]);
    content.set('/capture/queue.json', [json, JSON.stringify(metadata)]);
  }
  signal?.throwIfAborted();

  const server = createServer((request, response) => {
    function send(status, type, body, extra = {}) {
      response.writeHead(status, { ...headers, ...extra, 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
      response.end(request.method === 'HEAD' ? undefined : body);
    }

    const text = 'text/plain; charset=utf-8';
    if (request.headers.host !== host) return send(403, text, 'Unexpected host');
    if (!['GET', 'HEAD'].includes(request.method)) return send(405, text, 'Method not allowed', { Allow: 'GET, HEAD' });
    const asset = content.get(request.url);
    if (!asset) return send(404, text, 'Asset not found');
    send(200, ...asset);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port, signal }, resolve);
  });
  const host = '127.0.0.1:' + server.address().port;
  const url = 'http://' + host + '/' + (demo ? '#demo' : '');
  onListening(url);
  let opened = false;
  if (browser && !signal?.aborted) {
    try {
      opened = await launch(url);
    } catch {
      opened = false;
    }
  }
  return { server, url, opened };
}

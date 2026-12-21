'use strict';
// Northwind Checkout HTTP application.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const logger = require('./log');
const catalog = require('./catalog');
const { createMetrics } = require('./metrics');
const { createSearch } = require('./search');
const { createCheckout, HttpError } = require('./checkout');
const { createReceipts } = require('./receipts');

const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8',
};
const MAX_BODY = 64 * 1024;

function clientOf(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function send(res, status, body, type = 'application/json') {
  const buf = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.nwBytes = buf.length;
  res.writeHead(status, { 'content-type': type, 'content-length': buf.length, 'cache-control': 'no-store' });
  res.end(buf);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new HttpError(413, 'payload_too_large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (_) { reject(new HttpError(400, 'invalid_json')); }
    });
    req.on('error', reject);
  });
}

function serveStatic(res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch (_) { return send(res, 400, { error: 'bad_request' }); }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.resolve(PUBLIC_DIR, '.' + rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 404, { error: 'not_found' });
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, { error: 'not_found' });
    res.nwBytes = data.length;
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'content-length': data.length, 'cache-control': 'no-cache' });
    res.end(data);
  });
}

function createApp(config = {}) {
  const cfg = { slot: 'blue', paygateUrl: 'http://127.0.0.1:7300', ...config };
  logger.configure({ slot: cfg.slot, quiet: cfg.quiet });
  const startedAt = Date.now();
  const metrics = createMetrics();
  const search = createSearch();
  const checkout = createCheckout(cfg);
  const receipts = createReceipts(ROOT);

  async function route(req, res, url, client) {
    const { pathname } = url;
    const get = req.method === 'GET' || req.method === 'HEAD';

    if (get && pathname === '/healthz') return send(res, 200, { ok: true, slot: cfg.slot, uptimeS: Math.round((Date.now() - startedAt) / 1000) });
    if (get && pathname === '/_metrics') return send(res, 200, { slot: cfg.slot, ...metrics.snapshot({ cacheSize: search.size(), ordersTotal: checkout.count() }) });

    if (get && pathname === '/api/products') {
      const out = search.run(req.url, url.searchParams.get('q') || '', url.searchParams.get('category') || '');
      return send(res, out.status, out.body);
    }
    if (get && pathname.startsWith('/api/products/')) {
      const p = catalog.get(pathname.slice('/api/products/'.length));
      return p ? send(res, 200, p) : send(res, 404, { error: 'product_not_found' });
    }
    if (req.method === 'POST' && pathname === '/api/checkout') {
      return send(res, 200, await checkout.placeOrder(await readBody(req)));
    }
    if (get && pathname.startsWith('/api/orders/')) {
      const order = checkout.getOrder(decodeURIComponent(pathname.slice('/api/orders/'.length)));
      return order ? send(res, 200, order) : send(res, 404, { error: 'order_not_found' });
    }
    if (get && pathname === '/api/receipt') {
      const out = await receipts.read(url.searchParams.get('file'), client);
      return send(res, out.status, out.body, out.type);
    }
    if (get && !pathname.startsWith('/api/')) return serveStatic(res, pathname);
    return send(res, 404, { error: 'not_found' });
  }

  const server = http.createServer((req, res) => {
    const t0 = performance.now();
    const client = clientOf(req);
    metrics.begin();
    res.on('close', () => {
      const ms = Math.round((performance.now() - t0) * 10) / 10;
      metrics.end(ms, res.statusCode);
      const q = req.url.indexOf('?');
      if (req.url !== '/_metrics' && req.url !== '/healthz') {
        logger.log('req', {
          method: req.method, path: q < 0 ? req.url : req.url.slice(0, q), query: q < 0 ? '' : req.url.slice(q + 1),
          status: res.statusCode, ms, client, bytes: res.nwBytes || 0,
        });
      }
    });
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch (_) { return send(res, 400, { error: 'bad_request' }); }
    route(req, res, url, client).catch((err) => {
      if (!(err instanceof HttpError)) logger.error('route', err);
      if (res.headersSent) return res.destroy();
      send(res, err.status || 500, { error: err.code || 'internal_error' });
    });
  });
  server.on('close', () => metrics.stop());
  server.keepAliveTimeout = 30000;
  return server;
}

module.exports = { createApp };

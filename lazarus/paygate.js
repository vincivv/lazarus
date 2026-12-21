'use strict';
// Mock upstream payments provider "PayGate" (:7300). Mode v1 = legacy response shape,
// v2 = the "provider upgrade" response shape (an upstream change, not an attack).
const http = require('http');
const crypto = require('crypto');
const cfg = require('./config');

let mode = 'v1';
let server = null;
let charges = 0;

function respond(res, status, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': buf.length });
  res.end(buf);
}

function start() {
  return new Promise((resolve, reject) => {
    server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/healthz') return respond(res, 200, { ok: true, mode });
      if (req.method === 'POST' && req.url === '/v1/charges') {
        let raw = '';
        req.setEncoding('utf8');
        req.on('data', (c) => { raw += c; if (raw.length > 10000) req.destroy(); });
        req.on('end', () => {
          let body;
          try { body = JSON.parse(raw); } catch (_) { return respond(res, 400, { error: { type: 'invalid_request', message: 'bad json' } }); }
          const amount = Number(body.amount_cents);
          if (!Number.isInteger(amount) || amount <= 0) return respond(res, 422, { error: { type: 'invalid_amount' } });
          charges++;
          const id = 'ch_' + crypto.randomBytes(9).toString('hex');
          const delay = 25 + Math.random() * 45;
          setTimeout(() => {
            if (mode === 'v2') {
              respond(res, 200, { id, status: 'succeeded', api_version: '2026-12-01', charge: { amount: { value: amount, currency: String(body.currency || 'usd').toUpperCase() } } });
            } else {
              respond(res, 200, { id, status: 'succeeded', amount_cents: amount, currency: String(body.currency || 'usd') });
            }
          }, delay);
        });
        return;
      }
      respond(res, 404, { error: 'not_found' });
    });
    server.on('clientError', (e, s) => { try { s.destroy(); } catch (_) { /* ignore */ } });
    server.on('error', reject);
    server.listen(cfg.PORT_PAYGATE, '127.0.0.1', () => resolve(server));
  });
}

module.exports = {
  start,
  stop: () => new Promise((r) => { if (!server) return r(); server.close(() => r()); if (server.closeAllConnections) server.closeAllConnections(); setTimeout(r, 200); }),
  setMode: (m) => { mode = m === 'v2' ? 'v2' : 'v1'; },
  getMode: () => mode,
  charges: () => charges,
};

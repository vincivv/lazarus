'use strict';
const http = require('http');
const { performance } = require('perf_hooks');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Minimal promise HTTP client. Never rejects: resolves {status:0, error} on network failure/timeout.
function httpReq({ host = '127.0.0.1', port, method = 'GET', path = '/', headers = {}, body, timeout = 5000, agent, maxBody = 1 << 20 }) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    let settled = false;
    const done = (r) => { if (settled) return; settled = true; clearTimeout(timer); r.ms = Math.round((performance.now() - t0) * 10) / 10; resolve(r); };
    let req;
    const timer = setTimeout(() => { try { req.destroy(); } catch (_) { /* ignore */ } done({ status: 0, error: 'timeout', body: '' }); }, timeout);
    const h = { ...headers };
    const data = body === undefined ? null : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
    if (data) { h['content-length'] = data.length; if (!h['content-type']) h['content-type'] = 'application/json'; }
    try {
      req = http.request({ host, port, method, path, headers: h, agent }, (res) => {
        const chunks = [];
        let n = 0;
        res.on('data', (c) => { n += c.length; if (n <= maxBody) chunks.push(c); });
        res.on('end', () => done({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8'), bytes: n }));
        res.on('error', (e) => done({ status: 0, error: e.code || e.message, body: '' }));
      });
    } catch (e) { return done({ status: 0, error: e.message, body: '' }); }
    req.on('error', (e) => done({ status: 0, error: e.code || e.message, body: '' }));
    req.end(data || undefined);
  });
}

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const rint = (a, b) => a + Math.floor(Math.random() * (b - a + 1));

module.exports = { sleep, httpReq, pick, rint };

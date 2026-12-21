'use strict';
// Minimal in-process PayGate stand-in (v1 response shape) for the test suite.
const http = require('http');

function startMockPaygate() {
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== '/v1/charges') { res.writeHead(404); return res.end('{}'); }
      const body = JSON.parse(raw || '{}');
      calls.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: `ch_${calls.length}`, status: 'succeeded', amount_cents: body.amount_cents, currency: body.currency }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}`, calls, close: () => new Promise((r) => server.close(r)),
  })));
}

module.exports = { startMockPaygate };

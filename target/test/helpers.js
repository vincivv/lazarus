'use strict';
const http = require('http');
const { createApp } = require('../src/app');
const { startMockPaygate } = require('./mock-paygate');

// Boots the app on a random port against a fresh mock PayGate.
async function boot() {
  const paygate = await startMockPaygate();
  const server = createApp({ slot: 'test', paygateUrl: paygate.url, quiet: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base, paygate,
    async close() { server.closeAllConnections(); await new Promise((r) => server.close(r)); await paygate.close(); },
  };
}

// Tiny fetch wrapper that returns { status, headers, text, json() }.
function request(base, path, { method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request(base + path, { method, headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {} }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

module.exports = { boot, request };

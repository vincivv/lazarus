'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, request } = require('./helpers');

test('GET /healthz', async () => {
  const app = await boot();
  try {
    const out = (await request(app.base, '/healthz')).json();
    assert.equal(out.ok, true);
    assert.equal(out.slot, 'test');
    assert.equal(typeof out.uptimeS, 'number');
  } finally { await app.close(); }
});

test('GET /_metrics has the expected shape', async () => {
  const app = await boot();
  try {
    await request(app.base, '/api/products');
    const m = (await request(app.base, '/_metrics')).json();
    for (const k of ['t', 'rssMB', 'heapUsedMB', 'eventLoopLagMs', 'inflight', 'rps', 'p50', 'p95', 'errRate', 'cacheSize', 'ordersTotal']) {
      assert.equal(typeof m[k], 'number', `${k} should be a number`);
    }
    assert.equal(m.slot, 'test');
    assert.ok(m.cacheSize >= 1);
    assert.ok(m.rps > 0);
  } finally { await app.close(); }
});

test('GET /api/receipt serves a receipt and 404s on a missing file', async () => {
  const app = await boot();
  try {
    const ok = await request(app.base, '/api/receipt?file=receipt-1001.txt');
    assert.equal(ok.status, 200);
    assert.match(ok.headers['content-type'], /text\/plain/);
    assert.match(ok.text, /NW-1001/);
    assert.equal((await request(app.base, '/api/receipt?file=receipt-9999.txt')).status, 404);
    assert.equal((await request(app.base, '/api/receipt')).status, 400);
  } finally { await app.close(); }
});

test('storefront is served from /', async () => {
  const app = await boot();
  try {
    const home = await request(app.base, '/');
    assert.equal(home.status, 200);
    assert.match(home.headers['content-type'], /text\/html/);
    assert.match(home.text, /Northwind/);
    assert.equal((await request(app.base, '/app.js')).status, 200);
    assert.equal((await request(app.base, '/styles.css')).status, 200);
  } finally { await app.close(); }
});

test('unknown routes return JSON 404', async () => {
  const app = await boot();
  try {
    const a = await request(app.base, '/api/nope');
    assert.equal(a.status, 404);
    assert.equal(a.json().error, 'not_found');
    assert.equal((await request(app.base, '/missing.html')).status, 404);
  } finally { await app.close(); }
});

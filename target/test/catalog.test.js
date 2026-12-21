'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const catalog = require('../src/catalog');
const { boot, request } = require('./helpers');

test('catalog: search matches every term across name and tags', () => {
  const names = catalog.find('red shoes').map((p) => p.name);
  assert.deepEqual(names, ['Red Trail Running Shoes']);
  assert.ok(catalog.find('usb-c cable').some((p) => p.id === 'p-110'));
  assert.equal(catalog.find('zzzz').length, 0);
});

test('catalog: category filter is case-insensitive', () => {
  const audio = catalog.find('', 'audio');
  assert.ok(audio.length >= 3);
  assert.ok(audio.every((p) => p.category === 'Audio'));
});

test('cart pricing: shipping threshold and tax', () => {
  const small = catalog.priceCart([{ id: 'p-110', qty: 1 }]); // $14.00
  assert.equal(small.subtotalCents, 1400);
  assert.equal(small.shippingCents, 699);
  assert.equal(small.taxCents, 119);
  assert.equal(small.totalCents, 1400 + 699 + 119);
  const big = catalog.priceCart([{ id: 'p-100', qty: 1 }]); // $129.00
  assert.equal(big.shippingCents, 0);
  assert.equal(big.totalCents, 12900 + Math.round(12900 * 0.085));
});

test('cart pricing: rejects unknown products and bad quantities', () => {
  assert.equal(catalog.priceCart([{ id: 'nope', qty: 1 }]), null);
  assert.equal(catalog.priceCart([{ id: 'p-110', qty: 0 }]), null);
  assert.equal(catalog.priceCart([]), null);
});

test('GET /api/products lists, searches and filters', async () => {
  const app = await boot();
  try {
    const all = (await request(app.base, '/api/products')).json();
    assert.equal(all.count, catalog.all().length);
    const hit = (await request(app.base, '/api/products?q=red%20shoes')).json();
    assert.equal(hit.count, 1);
    assert.equal(hit.results[0].id, 'p-120');
    const cat = (await request(app.base, '/api/products?category=Kitchen')).json();
    assert.ok(cat.results.every((p) => p.category === 'Kitchen'));
    const miss = (await request(app.base, '/api/products?q=unicorn')).json();
    assert.equal(miss.count, 0);
  } finally { await app.close(); }
});

test('GET /api/products validates the search term', async () => {
  const app = await boot();
  try {
    const bad = await request(app.base, '/api/products?q=' + encodeURIComponent('red <shoes>'));
    assert.equal(bad.status, 400);
    assert.equal(bad.json().error, 'invalid_query');
    const ok = await request(app.base, '/api/products?q=usb-c%20cable');
    assert.equal(ok.status, 200);
  } finally { await app.close(); }
});

test('GET /api/products/:id and 404 for unknown', async () => {
  const app = await boot();
  try {
    const p = await request(app.base, '/api/products/p-111');
    assert.equal(p.status, 200);
    assert.equal(p.json().name, '65W GaN Charger');
    assert.equal((await request(app.base, '/api/products/p-999')).status, 404);
  } finally { await app.close(); }
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, request } = require('./helpers');

const order = (over = {}) => ({
  email: 'maya@example.com',
  items: [{ id: 'p-111', qty: 1 }, { id: 'p-110', qty: 2 }],
  card: { last4: '4242', token: 'tok_test_4242' },
  ...over,
});

test('POST /api/checkout charges the cart total and returns the order', async () => {
  const app = await boot();
  try {
    const res = await request(app.base, '/api/checkout', { method: 'POST', body: order() });
    assert.equal(res.status, 200);
    const out = res.json();
    const expected = 6700 + 699 + 570; // subtotal + shipping + tax
    assert.equal(out.total, expected / 100);
    assert.equal(out.currency, 'USD');
    assert.equal(out.status, 'paid');
    assert.match(out.orderId, /^NW-\d+$/);
    assert.equal(app.paygate.calls[0].amount_cents, expected);
    const stored = (await request(app.base, `/api/orders/${out.orderId}`)).json();
    assert.equal(stored.total, out.total);
    assert.equal(stored.email, 'maya@example.com');
  } finally { await app.close(); }
});

test('POST /api/checkout rejects bad input', async () => {
  const app = await boot();
  try {
    const post = (body) => request(app.base, '/api/checkout', { method: 'POST', body });
    assert.equal((await post(order({ email: 'nope' }))).status, 400);
    assert.equal((await post(order({ items: [] }))).status, 400);
    assert.equal((await post(order({ items: [{ id: 'zzz', qty: 1 }] }))).status, 400);
    assert.equal((await post(order({ card: { last4: '12', token: 'x' } }))).status, 400);
    assert.equal(app.paygate.calls.length, 0);
  } finally { await app.close(); }
});

test('GET /api/orders/:id returns 404 for unknown orders', async () => {
  const app = await boot();
  try {
    assert.equal((await request(app.base, '/api/orders/NW-0')).status, 404);
  } finally { await app.close(); }
});

'use strict';
// Checkout: prices the cart, charges the card through PayGate and records the order.
const http = require('http');
const { performance } = require('perf_hooks');
const catalog = require('./catalog');
const { log, error } = require('./log');

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

class HttpError extends Error {
  constructor(status, code, message) { super(message || code); this.status = status; this.code = code; }
}

// POST /v1/charges on the payment provider; resolves { status, raw }.
function postCharge(baseUrl, payload) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(payload);
    const req = http.request(`${baseUrl}/v1/charges`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
      timeout: 4000,
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { raw += c; });
      res.on('end', () => resolve({ status: res.statusCode, raw }));
    });
    req.on('timeout', () => req.destroy(new Error('paygate timeout')));
    req.on('error', reject);
    req.end(data);
  });
}

function createCheckout(config) {
  const orders = new Map();
  let nextId = 2001;

  async function placeOrder(input) {
    const { email, items, card } = input || {};
    if (typeof email !== 'string' || !EMAIL.test(email)) throw new HttpError(400, 'invalid_email');
    if (!Array.isArray(items)) throw new HttpError(400, 'invalid_items');
    if (!card || !/^\d{4}$/.test(String(card.last4)) || typeof card.token !== 'string' || !card.token) throw new HttpError(400, 'invalid_card');
    const cart = catalog.priceCart(items);
    if (!cart) throw new HttpError(400, 'invalid_cart');

    const orderId = `NW-${nextId++}`;
    const t0 = performance.now();
    let up;
    try {
      up = await postCharge(config.paygateUrl, { amount_cents: cart.totalCents, currency: 'usd', email });
    } catch (err) {
      error('checkout.charge', err);
      throw new HttpError(502, 'payment_unavailable', 'The payment provider did not respond.');
    }
    if (up.status >= 400) {
      log('charge', { orderId, cartCents: cart.totalCents, chargedCents: null, upstreamStatus: up.status, upstreamBody: up.raw.slice(0, 400), ms: Math.round(performance.now() - t0) }, 'warn');
      throw new HttpError(402, 'card_declined');
    }

    let res = {};
    try { res = JSON.parse(up.raw); } catch (_) { /* treated as an empty response */ }
    const chargedCents = res.amount_cents;
    log('charge', { orderId, cartCents: cart.totalCents, chargedCents, upstreamStatus: up.status, upstreamBody: up.raw.slice(0, 400), ms: Math.round(performance.now() - t0) });

    const order = {
      orderId, email, lines: cart.lines, cartCents: cart.totalCents,
      totalCents: chargedCents, total: chargedCents / 100, currency: 'USD',
      status: res.status === 'succeeded' ? 'paid' : 'pending', card: { last4: card.last4 }, createdAt: new Date().toISOString(),
    };
    orders.set(orderId, order);
    log('order', { orderId, cartCents: cart.totalCents, totalCents: order.totalCents, status: order.status });
    return { orderId, total: order.total, currency: order.currency, status: order.status };
  }

  return { placeOrder, getOrder: (id) => orders.get(id) || null, count: () => orders.size };
}

module.exports = { createCheckout, HttpError };

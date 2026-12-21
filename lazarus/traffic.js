'use strict';
// Baseline "customer" traffic generator: realistic mix of browse/search/detail/checkout/receipt
// requests through the front door, from client IPs in 198.51.100.0/24.
const http = require('http');
const cfg = require('./config');
const { httpReq, pick, rint, sleep } = require('./util');

const agent = new http.Agent({ keepAlive: true, maxSockets: 80 });
const TERMS = ['red shoes', 'usb-c cable', 'headphones', 'keyboard', 'coffee', 'backpack', 'charger', 'wireless', 'laptop stand', 'tent', 'water bottle', 'speaker', 'monitor', 'knife', 'lantern', 'mouse', 'boots', 'power bank'];
const CATS = ['Audio', 'Charging', 'Footwear', 'Office', 'Outdoor', 'Kitchen'];
const EMAILS = ['ava.chen', 'noah.patel', 'mia.garcia', 'liam.okafor', 'zoe.kim', 'eli.rossi', 'ivy.nguyen', 'omar.haddad', 'sofia.berg', 'jack.tanaka'];

let running = false, loopId = 0, inflight = 0;
let productIds = ['p-100', 'p-110', 'p-111', 'p-120', 'p-130', 'p-140', 'p-150'];
let rps = cfg.TRAFFIC_RPS;
let checkoutBoost = 0; // extra checkouts/sec while an upstream incident is live (customers keep buying)
const stats = { sent: 0, ok: 0, failed: 0 };

const ip = () => cfg.CUSTOMER_NET + rint(2, 240);

function send(method, path, body) {
  if (inflight > 90) return; // client-side backpressure when the app is wedged
  inflight++;
  stats.sent++;
  httpReq({ port: cfg.PORT_PROXY, method, path, body, headers: { 'x-forwarded-for': ip(), 'user-agent': 'Mozilla/5.0 (customer)' }, timeout: 8000, agent, maxBody: 4096 })
    .then((r) => { if (r.status >= 200 && r.status < 400) stats.ok++; else stats.failed++; })
    .finally(() => { inflight--; });
}

function checkout() {
  const n = rint(1, 3);
  const items = [];
  for (let i = 0; i < n; i++) items.push({ id: pick(productIds), qty: rint(1, 2) });
  const uniq = [...new Map(items.map((i) => [i.id, i])).values()];
  send('POST', '/api/checkout', { email: `${pick(EMAILS)}${rint(1, 99)}@example.com`, items: uniq, card: { last4: String(rint(1000, 9999)), token: 'tok_' + Math.random().toString(36).slice(2, 12) } });
}

function oneAction() {
  const r = Math.random();
  if (r < 0.14) return send('GET', '/');
  if (r < 0.34) return send('GET', '/api/products');
  if (r < 0.44) return send('GET', '/api/products?category=' + pick(CATS));
  if (r < 0.66) return send('GET', '/api/products?q=' + encodeURIComponent(pick(TERMS)));
  if (r < 0.86) return send('GET', '/api/products/' + pick(productIds));
  if (r < 0.93) return send('GET', '/api/receipt?file=receipt-' + rint(1001, 1020) + '.txt');
  if (r < 0.98) return send('GET', '/app.js');
  return checkout();
}

async function learnProducts() {
  for (let i = 0; i < 20; i++) {
    const r = await httpReq({ port: cfg.PORT_PROXY, path: '/api/products', headers: { 'x-forwarded-for': ip() }, timeout: 3000 });
    if (r.status === 200) {
      try { const ids = JSON.parse(r.body).results.map((p) => p.id); if (ids.length) { productIds = ids; return; } } catch (_) { /* retry */ }
    }
    await sleep(500);
  }
}

async function loop(my) {
  let carry = 0;
  let last = Date.now();
  while (running && my === loopId) {
    await sleep(40);
    const now = Date.now();
    const dt = (now - last) / 1000; last = now;
    carry += dt * rps; // Poisson-ish: jitter via random rounding
    let n = Math.floor(carry);
    carry -= n;
    if (Math.random() < carry) { n++; carry = 0; }
    for (let i = 0; i < n; i++) oneAction();
    if (checkoutBoost > 0) { const m = Math.random() < checkoutBoost * dt ? 1 : 0; if (m) checkout(); }
  }
}

module.exports = {
  start() { if (running) return; running = true; const my = ++loopId; learnProducts(); loop(my); },
  stop() { running = false; loopId++; },
  setRps(n) { rps = n; },
  setCheckoutBoost(n) { checkoutBoost = n; },
  isRunning: () => running,
  stats: () => ({ ...stats, inflight }),
  learnProducts,
};

'use strict';
// Evidence collection from telemetry only: parsed app logs, proxy ring buffer, metric history.
// Produces (a) symptoms + evidence sections for the LLM prompt (never the root cause) and
// (b) captured attacker requests used by the gate's exploit replay.
const crypto = require('crypto');
const cfg = require('./config');
const proxy = require('./proxy');
const sup = require('./supervisor');
const detector = require('./detector');

const WINDOW_MS = 60000;
const recentLogs = (evt, ms = WINDOW_MS) => {
  const cut = Date.now() - ms;
  return sup.logs().filter((l) => l.obj && l.obj.evt === evt && l.slot === sup.activeSlot() && Date.parse(l.obj.ts) >= cut).map((l) => l.obj);
};

const fmt = (o) => JSON.stringify(o);
const take = (a, n) => a.slice(0, n);

function series() {
  const h = detector.history().slice(-14);
  if (!h.length) return '(no samples)';
  const t0 = h[h.length - 1].t;
  return ['t(s)   lagMs  p95Ms  heapMB cacheSize rps   errRate probeOk'].concat(h.map((s) =>
    `${String(((s.t - t0) / 1000).toFixed(0)).padStart(4)}  ${String(s.lagMs).padStart(6)} ${String(s.p95).padStart(6)} ${String(Math.round(s.heapMB)).padStart(7)} ${String(s.cacheSize).padStart(9)} ${String(s.rps).padStart(5)} ${String(s.errRate).padStart(7)} ${s.ok ? 'yes' : 'NO'}`)).join('\n');
}

function redact(text) {
  // never ship secret values to the model: keep key names, mask values
  return String(text).replace(/^([A-Z0-9_]+)=(.+)$/gm, (_, k, v) => `${k}=<redacted ${v.length} chars>`);
}

function latency() {
  const reqs = recentLogs('req', 45000);
  const slow = reqs.filter((r) => r.ms > 400).sort((a, b) => b.ms - a.ms);
  const byClient = new Map();
  for (const r of slow) byClient.set(r.client, (byClient.get(r.client) || 0) + 1);
  let culprits = [...byClient.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).map(([ip]) => ip);
  if (!culprits.length) culprits = proxy.topClients(10).filter((c) => c.n >= 8 && c.slow >= 1).map((c) => c.ip).slice(0, 3);
  const bad = new Set(culprits);
  const urls = [];
  for (const r of slow) { const u = r.path + (r.query ? '?' + r.query : ''); if (bad.has(r.client) && !urls.includes(u)) urls.push(u); }
  if (!urls.length) for (const r of proxy.ring()) if (bad.has(r.client) && !urls.includes(r.url)) urls.push(r.url);
  const w = proxy.window(5);
  const sample = reqs.filter((r) => r.ms < 100).slice(-4);
  return {
    culprits,
    captured: take(urls, 4).map((u) => ({ method: 'GET', path: u })),
    symptoms: [
      `Event-loop lag p99 spiking (${detector.last() ? detector.last().lagMs : '?'} ms) while CPU-bound work blocks the Node.js thread`,
      `Front-door p95 latency ${w.p95} ms, error rate ${(w.errRate * 100).toFixed(1)}%, health probes timing out`,
      'Inflight requests queueing behind a few very slow handlers',
    ],
    sections: [
      { title: 'Metric series (last ~14 s)', body: series() },
      { title: 'Slowest requests measured inside the app (req log, ms = handler time)', body: take(slow, 8).map((r) => fmt({ client: r.client, method: r.method, path: r.path, query: r.query, status: r.status, ms: r.ms })).join('\n') || '(none captured)' },
      { title: 'For contrast: fast requests', body: sample.map((r) => fmt({ path: r.path, query: r.query, status: r.status, ms: r.ms })).join('\n') || '(none)' },
    ],
  };
}

function memory() {
  const top = proxy.topClients(6).slice(0, 6);
  const culprits = top.filter((c) => c.rps > 40 || (c.distinct > 120 && c.rps > 15)).map((c) => c.ip);
  const bad = new Set(culprits);
  const urls = [];
  for (const r of [...proxy.ring()].reverse()) if (bad.has(r.client) && urls.length < 6 && !urls.includes(r.url)) urls.push(r.url);
  const searches = recentLogs('search', 15000);
  const last = detector.last() || {};
  return {
    culprits,
    captured: take(urls, 3).map((u) => ({ method: 'GET', path: u })),
    symptoms: [
      `Heap used ${Math.round(last.heapMB || 0)} MB and climbing fast; response cache holds ${last.cacheSize || 0} entries`,
      `Request rate ${Math.round(proxy.window(3).rps)} req/s, a small number of clients responsible for most of it`,
      'RSS growth would exhaust container memory (OOM kill) within minutes at the current rate',
    ],
    sections: [
      { title: 'Metric series (last ~14 s)', body: series() },
      { title: 'Busiest clients over the last 5 s (front-door stats)', body: top.map((c) => fmt({ client: c.ip, requests: c.n, rps: Math.round(c.rps), distinctUrls: c.distinct })).join('\n') },
      { title: 'Sample request URLs from the busiest clients', body: urls.slice(0, 6).join('\n') || '(none)' },
      { title: 'Recent search log lines', body: take(searches.slice(-6), 6).map((s) => fmt({ q: s.q, cacheKey: s.cacheKey, cacheHit: s.cacheHit, cacheSize: s.cacheSize, ms: s.ms })).join('\n') || '(none)' },
    ],
  };
}

function data(quarantine) {
  const charges = recentLogs('charge', 40000);
  const orders = recentLogs('order', 40000);
  const badO = orders.filter((o) => !Number.isFinite(o.totalCents) || o.totalCents !== o.cartCents);
  const posts = proxy.ring().filter((r) => r.method === 'POST' && /\/api\/checkout/.test(r.url) && r.status === 200 && r.reqBody);
  const lastPost = posts[posts.length - 1];
  return {
    culprits: [],
    captured: lastPost ? [{ method: 'POST', path: '/api/checkout', body: lastPost.reqBody }] : [],
    symptoms: [
      `${badO.length} recent orders were stored with a missing/non-numeric total although HTTP stayed 200`,
      'No errors, no latency change, no crashes: only the data is wrong',
      'Started abruptly (no deploy on our side) while checkout traffic continued',
    ],
    sections: [
      { title: 'Recent charge log lines (upstreamBody = raw payment-provider response)', body: take(charges.slice(-5), 5).map((c) => fmt({ orderId: c.orderId, cartCents: c.cartCents, chargedCents: c.chargedCents, upstreamStatus: c.upstreamStatus, upstreamBody: c.upstreamBody })).join('\n') || '(none)' },
      { title: 'Recent order log lines', body: take(orders.slice(-5), 5).map((o) => fmt(o)).join('\n') || '(none)' },
      { title: 'Last known-good charge (before the anomaly)', body: (() => { const g = [...recentLogs('charge', 600000)].reverse().find((c) => Number.isFinite(c.chargedCents)); return g ? fmt({ orderId: g.orderId, cartCents: g.cartCents, chargedCents: g.chargedCents, upstreamBody: g.upstreamBody }) : '(none retained)'; })() },
      { title: 'Metric series (last ~14 s)', body: series() },
    ],
  };
}

function security() {
  const evs = detector.receiptEvents().map((e) => e.obj);
  const logs = recentLogs('receipt', 45000).filter((r) => !detector.insideReceipts(r.resolved));
  const all = evs.concat(logs).filter((e) => e.file !== undefined);
  const culprits = [...new Set(all.map((e) => e.client).filter(Boolean))];
  const files = [...new Set(all.map((e) => e.file))];
  const urls = files.map((f) => ({ method: 'GET', path: '/api/receipt?file=' + encodeURIComponent(f) }));
  for (const r of proxy.ring()) {
    if (/\/api\/receipt/.test(r.url) && /(\.\.|%2e|%2f)/i.test(r.url) && !urls.some((u) => u.path === r.url)) urls.push({ method: 'GET', path: r.url });
  }
  const leaked = [...proxy.ring()].reverse().find((r) => /\/api\/receipt/.test(r.url) && r.status === 200 && r.resBody && r.resBody.includes(cfg.CANARY));
  return {
    culprits,
    leaked: !!leaked,
    captured: urls.slice(0, 8),
    symptoms: [
      `${all.length} receipt reads resolved to paths outside the receipts directory in the last 45 s`,
      `${all.filter((e) => e.status === 200).length} of them were served successfully (HTTP 200)`,
      `Requested file parameters contain directory-traversal style sequences, from ${culprits.length} client(s)`,
    ],
    sections: [
      { title: 'receipt log lines whose resolved path is outside data/receipts', body: take(all.slice(-10), 10).map((e) => fmt({ file: e.file, resolved: e.resolved, status: e.status, bytes: e.bytes, client: e.client })).join('\n') || '(none)' },
      { title: 'Head of a successfully served out-of-bounds response (values redacted by Lazarus before sending)', body: leaked ? redact(leaked.resBody).slice(0, 500) : '(no 200 response captured)' },
    ],
  };
}

function collect(category, quarantine) {
  switch (category) {
    case 'latency': return latency();
    case 'memory': return memory();
    case 'data': return data(quarantine);
    case 'security': return security();
    default: return { culprits: [], captured: [], symptoms: ['unknown anomaly'], sections: [{ title: 'Metric series', body: series() }] };
  }
}

const newUuid = () => crypto.randomUUID();
// Make unique variants of a captured request (for the memory replay).
function variant(path) {
  if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(path)) return path.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/ig, newUuid());
  return path + (path.includes('?') ? '&' : '?') + '_r=' + newUuid();
}

module.exports = { collect, variant, redact, series, recentLogs };

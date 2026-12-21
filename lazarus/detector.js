'use strict';
// Anomaly detector. Telemetry only: /_metrics polled at 1 Hz from the active slot, front-door proxy
// stats and the parsed app logs. It knows nothing about the attack simulators.
const cfg = require('./config');
const bus = require('./bus');
const proxy = require('./proxy');
const sup = require('./supervisor');
const { httpReq } = require('./util');

const PROBE_TIMEOUT_MS = 900;
const HIST_MAX = 120;

const st = {
  timer: null, polling: false, hist: [], last: null, lastGood: null,
  onTrigger: null, busy: false, cooldownUntil: 0, floor: null,
  since: {}, badStreak: { latency: 0 }, probeFails: 0,
  badOrders: [], receiptEvents: [], ringSeen: 0, firstAnomaly: {}, lastMetricsEmit: 0,
};

const insideReceipts = (resolved) => typeof resolved === 'string' && /[\\/]data[\\/]receipts[\\/][^\\/]+$/.test(resolved) && !/\.\.[\\/]/.test(resolved);

function ingestLog(slot, obj) {
  if (!obj || slot !== sup.activeSlot()) return;
  const now = Date.now();
  if (obj.evt === 'order' || obj.evt === 'charge') {
    const bad = obj.evt === 'order'
      ? (!Number.isFinite(obj.totalCents) || obj.totalCents !== obj.cartCents)
      : (obj.upstreamStatus < 400 && !Number.isFinite(obj.chargedCents));
    if (bad) {
      st.badOrders.push({ t: now, orderId: obj.orderId, evt: obj.evt, obj });
      st.firstAnomaly.data = st.firstAnomaly.data || now;
    }
  } else if (obj.evt === 'receipt') {
    if (typeof obj.resolved === 'string' && !insideReceipts(obj.resolved)) {
      st.receiptEvents.push({ t: now, obj });
      st.firstAnomaly.security = st.firstAnomaly.security || now;
    }
  }
  evaluateLogRules();
}

function trim() {
  const cut = Date.now() - 20000;
  st.badOrders = st.badOrders.filter((e) => e.t >= cut);
  st.receiptEvents = st.receiptEvents.filter((e) => e.t >= cut);
}

function canTrigger() { return !st.busy && Date.now() >= st.cooldownUntil && !!st.onTrigger; }

function fire(category, title, severity, signals, firstSeenAt) {
  if (!canTrigger()) return;
  st.busy = true;
  st.onTrigger({ category, title, severity, signals, firstSeenAt: firstSeenAt || Date.now(), detectedAt: Date.now() });
}

function evaluateLogRules() {
  if (!canTrigger()) return;
  trim();
  const leakedNow = st.receiptEvents.some((e) => e.obj.status === 200);
  if (st.receiptEvents.length >= 2 || leakedNow) {
    const ev = st.receiptEvents;
    const leaked = ev.filter((e) => e.obj.status === 200).length;
    fire('security', 'Security anomaly: file reads outside the receipts directory', 'critical', [
      { label: 'Out-of-bounds file reads', value: ev.length },
      { label: 'Served successfully', value: leaked },
      { label: 'Distinct clients', value: new Set(ev.map((e) => e.obj.client)).size },
    ], st.firstAnomaly.security);
    return;
  }
  if (st.badOrders.length >= 2) {
    const orders = new Set(st.badOrders.map((e) => e.orderId));
    fire('data', 'Data integrity anomaly: orders recorded without a valid total', 'high', [
      { label: 'Orders with missing total', value: orders.size },
      { label: 'Charge responses unparseable', value: st.badOrders.filter((e) => e.evt === 'charge').length },
      { label: 'HTTP error rate', value: Math.round(proxy.window(5).errRate * 1000) / 10, unit: '%' },
    ], st.firstAnomaly.data);
  }
}

function checkCanaryInResponses() {
  const ring = proxy.ring();
  for (let i = ring.length - 1; i >= 0; i--) {
    const r = ring[i];
    if (r.t <= st.ringSeen) break;
    if (r.status === 200 && r.resBody && r.resBody.includes(cfg.CANARY) && /\/api\/receipt/.test(r.url)) {
      st.receiptEvents.push({ t: Date.now(), obj: { client: r.client, status: 200, resolved: '(canary seen in response)', file: r.url } });
      st.firstAnomaly.security = st.firstAnomaly.security || Date.now();
    }
  }
  if (ring.length) st.ringSeen = ring[ring.length - 1].t;
}

function healthOf(m, pw, probeOk) {
  let h = 'green';
  if (!probeOk || m.eventLoopLagMs > 250 || m.p95 > 700 || pw.errRate > 0.1) h = 'red';
  else if (m.eventLoopLagMs > 80 || m.p95 > 350 || pw.errRate > 0.02 || m.cacheSize > 1200) h = 'amber';
  if (st.floor === 'red') h = 'red';
  else if (st.floor === 'amber' && h === 'green') h = 'amber';
  return h;
}

async function tick() {
  if (st.polling) return;
  st.polling = true;
  const now = Date.now();
  try {
    const r = await httpReq({ port: sup.activePort(), path: '/_metrics', timeout: PROBE_TIMEOUT_MS });
    let m = null;
    if (r.status === 200) { try { m = JSON.parse(r.body); } catch (_) { m = null; } }
    const ok = !!m;
    const pw = proxy.window(3);
    const maint = sup.isMaintenance();
    if (ok) st.lastGood = m;
    const base = m || st.lastGood || { rssMB: 0, heapUsedMB: 0, eventLoopLagMs: 0, inflight: 0, p50: 0, p95: 0, cacheSize: 0, ordersTotal: 0 };
    const lag = ok ? base.eventLoopLagMs : Math.max(base.eventLoopLagMs, PROBE_TIMEOUT_MS);
    const p95 = Math.max(ok ? base.p95 : 0, pw.n >= 5 ? pw.p95 : 0);
    const sample = {
      t: now, ok, lagMs: Math.round(lag), p50: base.p50, p95, heapMB: base.heapUsedMB, rssMB: base.rssMB, cacheSize: base.cacheSize,
      ordersTotal: base.ordersTotal, inflight: base.inflight, rps: Math.round(pw.rps * 10) / 10, errRate: Math.round(pw.errRate * 1000) / 1000, maint,
    };
    st.hist.push(sample);
    if (st.hist.length > HIST_MAX) st.hist.shift();
    st.last = sample;
    const health = healthOf({ ...base, eventLoopLagMs: lag, p95 }, pw, ok || maint);
    bus.emit('metrics', { slot: sup.activeSlot(), rssMB: sample.rssMB, heapMB: sample.heapMB, lagMs: sample.lagMs, p50: sample.p50, p95: sample.p95, rps: sample.rps, errRate: sample.errRate, cacheSize: sample.cacheSize, ordersTotal: sample.ordersTotal, inflight: sample.inflight, health, blocked: proxy.blocked() });
    st.health = health;
    if (!maint) evaluateTelemetry(sample, pw);
    checkCanaryInResponses();
    evaluateLogRules();
  } catch (err) {
    console.error('[detector] tick error', err.message);
  } finally { st.polling = false; }
}

function evaluateTelemetry(s, pw) {
  if (!canTrigger()) return;
  const h = st.hist;
  const firstOf = (key, cond) => { if (cond) st.since[key] = st.since[key] || s.t; else delete st.since[key]; return !!cond; };

  // memory: runaway cache/heap growth
  const w8 = h.slice(-8), w3 = h.slice(-3);
  const heapGrowth = s.ok && w8.length >= 4 ? s.heapMB - Math.min(...w8.filter((x) => x.ok).map((x) => x.heapMB)) : 0;
  const cacheGrowth = s.ok && w3.length >= 2 ? s.cacheSize - Math.min(...w3.filter((x) => x.ok).map((x) => x.cacheSize)) : 0;
  const memBad = firstOf('memory', s.ok && (s.cacheSize > 1500 || heapGrowth > 80 || (cacheGrowth > 500 && s.cacheSize > 700)));
  if (memBad) {
    return fire('memory', 'Memory anomaly: heap and cache growing unbounded', 'high', [
      { label: 'Response cache entries', value: s.cacheSize },
      { label: 'Heap used', value: Math.round(s.heapMB), unit: 'MB' },
      { label: 'Heap growth (8 s)', value: Math.round(heapGrowth), unit: 'MB' },
      { label: 'Request rate', value: Math.round(pw.rps), unit: 'req/s' },
    ], st.since.memory);
  }

  // latency: event-loop saturation / health-probe timeouts / proxy-observed slow responses
  const bad = !s.ok || s.lagMs > 250 || (s.ok && s.p95 > 700) || (pw.n >= 8 && pw.p95 > 1500);
  firstOf('latency', bad);
  st.badStreak.latency = bad ? st.badStreak.latency + 1 : 0;
  if (st.badStreak.latency >= 2) {
    const w = h.slice(-3);
    fire('latency', 'Latency anomaly: event loop stalled, requests timing out', 'critical', [
      { label: 'Event-loop lag p99', value: Math.max(...w.map((x) => x.lagMs)), unit: 'ms' },
      { label: 'p95 latency', value: Math.max(...w.map((x) => x.p95)), unit: 'ms' },
      { label: 'Health probes failed', value: w.filter((x) => !x.ok).length, unit: `/${w.length}` },
      { label: 'Error rate', value: Math.round(pw.errRate * 1000) / 10, unit: '%' },
    ], st.since.latency);
  }
}

module.exports = {
  start(onTrigger) {
    st.onTrigger = onTrigger;
    sup.events.on('log', ({ slot, obj }) => ingestLog(slot, obj));
    clearInterval(st.timer);
    st.timer = setInterval(() => { tick(); }, 1000);
  },
  stop() { clearInterval(st.timer); },
  // healer hooks
  release(cooldownMs = cfg.COOLDOWN_MS) { st.busy = false; st.cooldownUntil = Date.now() + cooldownMs; st.since = {}; st.badStreak.latency = 0; st.badOrders = []; st.receiptEvents = []; st.firstAnomaly = {}; },
  setFloor(f) { st.floor = f; },
  reset() { st.busy = false; st.cooldownUntil = Date.now() + 3000; st.hist = []; st.lastGood = null; st.since = {}; st.badStreak.latency = 0; st.badOrders = []; st.receiptEvents = []; st.firstAnomaly = {}; st.floor = null; st.ringSeen = Date.now(); },
  history: () => st.hist.slice(),
  last: () => st.last,
  health: () => st.health || 'green',
  badOrders: () => st.badOrders.slice(),
  receiptEvents: () => st.receiptEvents.slice(),
  insideReceipts,
  isBusy: () => st.busy,
};

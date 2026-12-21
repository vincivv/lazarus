'use strict';
// Front-door reverse proxy (:7001). "Production traffic" flows through here.
// Responsibilities: blue/green upstream switch, traffic recording (ring buffer + rolling stats),
// containment primitives (blocklist, per-client rate limit, route shedding), upstream timeouts.
const http = require('http');
const cfg = require('./config');
const bus = require('./bus');

const UPSTREAM_TIMEOUT_MS = 5000;
const RING_MAX = 400;
const PER_CLIENT_RING_PER_SEC = 3;     // keeps a flood from evicting every benign sample
const BODY_CAP = 2048;
const REQ_BODY_MAX = 64 * 1024;
const BUCKETS = 40;                     // seconds of history kept for rolling stats

const agent = new http.Agent({ keepAlive: true, maxSockets: 400, keepAliveMsecs: 15000 });

const st = {
  server: null,
  active: { slot: 'blue', port: cfg.PORT_BLUE },
  blocklist: new Map(),                 // ip -> { since, reason }
  rate: new Map(),                      // ip -> { perSec, count, sec }
  shed: new Map(),                      // id -> { method, prefix, param, label }
  ring: [],
  ringTick: new Map(),                  // ip -> {sec, n}
  buckets: new Map(),                   // sec -> bucket
  totals: { requests: 0, failed: 0, blocked: 0, shed: 0, ratelimited: 0 },
  blockedHits: new Map(),               // ip -> count
  sampleBudget: { sec: 0, customer: 0, attacker: 0 },
};

const nowSec = () => Math.floor(Date.now() / 1000);
const isAttackerIp = (ip) => ip.startsWith(cfg.ATTACKER_NET);

function bucket(sec) {
  let b = st.buckets.get(sec);
  if (!b) {
    b = { sec, n: 0, failed: 0, lat: [], clients: new Map() };
    st.buckets.set(sec, b);
    for (const k of st.buckets.keys()) if (k < sec - BUCKETS) st.buckets.delete(k);
  }
  return b;
}

function clientOf(req) {
  const fwd = req.headers['x-forwarded-for'];
  let ip = fwd ? String(fwd).split(',')[0].trim() : (req.socket.remoteAddress || 'unknown');
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return ip.slice(0, 64);
}

function emitTraffic(rec, blocked) {
  const sec = nowSec();
  const sb = st.sampleBudget;
  if (sb.sec !== sec) { sb.sec = sec; sb.customer = 0; sb.attacker = 0; }
  const kind = isAttackerIp(rec.client) ? 'attacker' : 'customer';
  if (sb[kind] >= 12) return;
  sb[kind]++;
  const e = { kind, method: rec.method, path: rec.url.slice(0, 140), status: rec.status, ms: rec.ms, client: rec.client };
  if (blocked) e.blocked = true;
  bus.emit('traffic', e);
}

function record(rec, extra) {
  const sec = nowSec();
  const b = bucket(sec);
  st.totals.requests++;
  b.n++;
  const failed = rec.status >= 500 && !rec.shed;
  if (failed) { b.failed++; st.totals.failed++; }
  if (b.lat.length < 3000) b.lat.push(rec.ms);
  let c = b.clients.get(rec.client);
  if (!c) { c = { n: 0, urls: new Set(), slow: 0 }; b.clients.set(rec.client, c); }
  c.n++;
  if (c.urls.size < 400) c.urls.add(rec.url);
  if (rec.ms > 1000) c.slow++;
  // ring buffer with per-client throttle
  const t = st.ringTick.get(rec.client);
  if (!t || t.sec !== sec) st.ringTick.set(rec.client, { sec, n: 1 });
  else t.n++;
  if (!t || t.sec !== sec || t.n <= PER_CLIENT_RING_PER_SEC) {
    st.ring.push({ ...rec, ...extra });
    if (st.ring.length > RING_MAX) st.ring.shift();
  }
  if (st.ringTick.size > 2000) st.ringTick.clear();
  emitTraffic(rec, false);
}

function pct(arr, p) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
}

// Rolling stats over the last `sec` seconds (excluding the in-progress second when sec>1).
function window(sec = 3) {
  const now = nowSec();
  let n = 0, failed = 0, lat = [];
  for (let s = now - sec + 1; s <= now; s++) {
    const b = st.buckets.get(s);
    if (!b) continue;
    n += b.n; failed += b.failed; lat = lat.concat(b.lat);
  }
  return { n, rps: n / sec, failed, errRate: n ? failed / n : 0, p50: pct(lat, 0.5), p95: pct(lat, 0.95), p99: pct(lat, 0.99) };
}

// Per-client activity over the last `sec` seconds, busiest first.
function topClients(sec = 5) {
  const now = nowSec();
  const agg = new Map();
  for (let s = now - sec + 1; s <= now; s++) {
    const b = st.buckets.get(s);
    if (!b) continue;
    for (const [ip, c] of b.clients) {
      let a = agg.get(ip);
      if (!a) { a = { ip, n: 0, slow: 0, urls: new Set() }; agg.set(ip, a); }
      a.n += c.n; a.slow += c.slow;
      for (const u of c.urls) if (a.urls.size < 1000) a.urls.add(u);
    }
  }
  return [...agg.values()].map((a) => ({ ip: a.ip, n: a.n, rps: a.n / sec, slow: a.slow, distinct: a.urls.size })).sort((x, y) => y.n - x.n);
}

function shedMatch(req, pathname, searchParams) {
  for (const r of st.shed.values()) {
    if (r.method && r.method !== req.method) continue;
    if (!pathname.startsWith(r.prefix)) continue;
    if (r.param && !searchParams.has(r.param)) continue;
    return r;
  }
  return null;
}

function reject(res, status, body, headers = {}) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': buf.length, 'x-served-by': 'lazarus-edge', ...headers });
  res.end(buf);
}

function forward(req, res, ctx, attempt) {
  const port = st.active.port;
  const slot = st.active.slot;
  const headers = { ...req.headers, 'x-forwarded-for': ctx.client, connection: 'keep-alive' };
  delete headers['content-length'];
  if (ctx.body.length) headers['content-length'] = ctx.body.length;
  let done = false;
  let timer = null;
  const finish = (status, extra) => {
    if (done) return; done = true; clearTimeout(timer);
    const ms = Math.round((Date.now() - ctx.t0) * 10) / 10;
    record({ t: ctx.t0, client: ctx.client, method: req.method, url: req.url, status, ms }, { slot, reqBody: ctx.body.length ? ctx.body.toString('utf8', 0, BODY_CAP) : '', ...extra });
  };
  const up = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers, agent }, (upRes) => {
    const chunks = [];
    let cap = 0, bytes = 0;
    upRes.on('data', (c) => { bytes += c.length; if (cap < BODY_CAP) { chunks.push(c.slice(0, BODY_CAP - cap)); cap += Math.min(c.length, BODY_CAP - cap); } });
    upRes.on('end', () => finish(upRes.statusCode, { resBody: Buffer.concat(chunks).toString('utf8'), resBytes: bytes, ct: upRes.headers['content-type'] || '' }));
    upRes.on('error', () => finish(502, {}));
    if (!res.headersSent) res.writeHead(upRes.statusCode, { ...upRes.headers, 'x-served-by': slot });
    upRes.pipe(res);
  });
  timer = setTimeout(() => {
    up.destroy(new Error('timeout'));
    if (!res.headersSent) { reject(res, 504, { error: 'upstream_timeout' }); finish(504, { resBody: '', resBytes: 0 }); }
    else { res.destroy(); finish(504, {}); }
  }, UPSTREAM_TIMEOUT_MS);
  up.on('error', (err) => {
    if (done) return;
    const retriable = (err.code === 'ECONNREFUSED' || (err.code === 'ECONNRESET' && (req.method === 'GET' || req.method === 'HEAD'))) && attempt < 8 && !res.headersSent;
    if (retriable) { clearTimeout(timer); done = true; setTimeout(() => { if (!res.destroyed) forward(req, res, ctx, attempt + 1); }, 150); return; }
    if (!res.headersSent) { reject(res, 502, { error: 'bad_gateway' }); finish(502, { resBody: '', resBytes: 0 }); }
    else { res.destroy(); finish(502, {}); }
  });
  res.on('close', () => { if (!done && !res.writableEnded) up.destroy(); });
  up.end(ctx.body);
}

function handle(req, res) {
  const t0 = Date.now();
  const client = clientOf(req);
  let url;
  try { url = new URL(req.url, 'http://x'); } catch (_) { return reject(res, 400, { error: 'bad_request' }); }

  const bl = st.blocklist.get(client);
  if (bl) {
    st.totals.blocked++;
    st.blockedHits.set(client, (st.blockedHits.get(client) || 0) + 1);
    req.resume();
    reject(res, 403, { error: 'forbidden', message: 'Client blocked by Lazarus containment.' });
    emitTraffic({ client, method: req.method, url: req.url, status: 403, ms: 0 }, true);
    return;
  }
  const rl = st.rate.get(client);
  if (rl) {
    const sec = nowSec();
    if (rl.sec !== sec) { rl.sec = sec; rl.count = 0; }
    if (++rl.count > rl.perSec) {
      st.totals.ratelimited++;
      req.resume();
      reject(res, 429, { error: 'rate_limited' }, { 'retry-after': '1' });
      emitTraffic({ client, method: req.method, url: req.url, status: 429, ms: 0 }, true);
      return;
    }
  }
  const shed = shedMatch(req, url.pathname, url.searchParams);
  if (shed) {
    st.totals.shed++;
    req.resume();
    reject(res, 503, { error: 'degraded', message: shed.message || 'This feature is temporarily unavailable.' }, { 'retry-after': '5' });
    const rec = { t: t0, client, method: req.method, url: req.url, status: 503, ms: 0, shed: true };
    bucket(nowSec()).n++;
    emitTraffic(rec, false);
    return;
  }

  const chunks = [];
  let size = 0, aborted = false;
  req.on('data', (c) => { size += c.length; if (size > REQ_BODY_MAX) { if (!aborted) { aborted = true; reject(res, 413, { error: 'payload_too_large' }); req.destroy(); } return; } chunks.push(c); });
  req.on('error', () => { aborted = true; });
  req.on('end', () => {
    if (aborted) return;
    try { forward(req, res, { client, t0, body: Buffer.concat(chunks) }, 0); }
    catch (err) { try { reject(res, 500, { error: 'proxy_error' }); } catch (_) { /* ignore */ } }
  });
}

function start() {
  return new Promise((resolveP, rejectP) => {
    const fail = (res) => { if (!res.headersSent) reject(res, 500, { error: 'proxy_error' }); else res.destroy(); };
    const server = http.createServer((req, res) => {
      try { handle(req, res); } catch (err) { try { fail(res); } catch (_) { /* ignore */ } }
    });
    server.on('clientError', (err, socket) => { try { socket.destroy(); } catch (_) { /* ignore */ } });
    server.on('error', (err) => rejectP(err));
    server.keepAliveTimeout = 30000;
    server.listen(cfg.PORT_PROXY, '0.0.0.0', () => { st.server = server; resolveP(server); });
  });
}

module.exports = {
  start,
  stop: () => new Promise((r) => { if (!st.server) return r(); st.server.close(() => r()); if (st.server.closeAllConnections) st.server.closeAllConnections(); setTimeout(r, 300); }),
  setActive: (slot, port) => { st.active = { slot, port }; },
  getActive: () => ({ ...st.active }),
  // containment
  block(ip, reason = 'containment') { if (!st.blocklist.has(ip)) st.blocklist.set(ip, { since: Date.now(), reason }); },
  blocked: () => [...st.blocklist.keys()],
  isBlocked: (ip) => st.blocklist.has(ip),
  rateLimit(ip, perSec) { st.rate.set(ip, { perSec, count: 0, sec: 0 }); },
  shedRoute(id, rule) { st.shed.set(id, rule); },
  unshed(id) { st.shed.delete(id); },
  shedding: () => [...st.shed.keys()],
  resetContainment() { st.blocklist.clear(); st.rate.clear(); st.shed.clear(); st.blockedHits.clear(); },
  // telemetry
  window, topClients,
  ring: () => st.ring,
  totals: () => ({ ...st.totals }),
  blockedHits: (ip) => st.blockedHits.get(ip) || 0,
  clearHistory() { st.ring = []; st.buckets.clear(); st.ringTick.clear(); },
  isAttackerIp,
  agent,
};

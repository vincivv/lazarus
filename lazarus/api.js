'use strict';
// Control-plane HTTP API + static web UI + SSE, all on :7010 (default; LAZARUS_PORT overrides).
//
// Endpoints: GET /api/state | POST /api/attack/:id | POST /api/attack/:id/stop | POST /api/reset
//   POST /api/mode {"mode":"live"|"recorded"} | GET /api/report/:id (markdown) | GET /api/commits | GET /api/config
//   GET /api/events (SSE). Presenter: POST /api/presenter/poison (next deployed patch is sabotaged to show auto-rollback). Test hooks (only with LAZARUS_TEST_HOOKS=1): POST /api/_test/rollback-next
//
// SSE contract: exactly as SPEC.md section 4 (no deviations). Notes on behaviour:
//  * `snapshot` is sent on connect, then a replay of the last <=300 events (llm.delta tokens are coalesced in
//    the replay buffer; `metrics`/`traffic` are not replayed). A fresh `snapshot` event is also broadcast
//    after POST /api/reset (right after the `reset` event) so clients can re-hydrate.
//  * `tMs` in incident.stage is ms since incident open (= detection time); `ttdMs` is detection delay.
//  * `incident.resolved.timings.totalMs` (MTTR) = ttdMs + (resolved - detected), i.e. from the first anomalous sample.
//  * `incident.rolled_back` may be followed by further attempts and a later `incident.resolved`.
//  * `contain.action` only uses the 5 contract values; recycling a wedged worker is described in `detail`.
const http = require('http');
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const bus = require('./bus');
const proxy = require('./proxy');
const paygate = require('./paygate');
const sup = require('./supervisor');
const traffic = require('./traffic');
const attacks = require('./attacks');
const detector = require('./detector');
const healer = require('./healer');

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.webp': 'image/webp', '.gif': 'image/gif', '.map': 'application/json' };
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type' };

let resetting = null;
const clients = new Set();

function json(res, status, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': buf.length, 'cache-control': 'no-store', ...CORS });
  res.end(buf);
}

function readJson(req) {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (c) => { s += c; if (s.length > 20000) req.destroy(); });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (_) { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}

function snapshotPayload() { return healer.snapshot(); }

async function doReset() {
  if (resetting) return resetting;
  resetting = (async () => {
    attacks.stopAll('reset');
    traffic.setCheckoutBoost(0);
    await healer.reset();
    proxy.resetContainment();
    paygate.setMode('v1');
    detector.reset();
    await sup.resetBaseline();
    proxy.clearHistory();
    detector.reset();
    bus.clear();
    bus.emit('reset', {});
    bus.emit('snapshot', snapshotPayload());
  })().finally(() => { resetting = null; });
  return resetting;
}

// Polling fallback for networks/tunnels that buffer SSE: GET /api/poll?since=<id> (-1 = full hydrate)
const ring = [];
bus.on((e) => { ring.push(e); if (ring.length > 900) ring.shift(); });
function poll(res, since) {
  let events, last = ring.length ? ring[ring.length - 1].id : 0;
  if (since < 0) events = [{ id: 0, t: Date.now(), type: 'snapshot', ...snapshotPayload() }, ...ring.filter((e) => e.type === 'metrics').slice(-70), ...bus.replay().filter((e) => e.type !== 'snapshot')];
  else events = ring.filter((e) => e.id > since).slice(-500);
  json(res, 200, { events, last });
}

function sse(req, res) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no', ...CORS });
  if (res.socket) { res.socket.setNoDelay(true); res.socket.setKeepAlive(true, 10000); }
  if (res.flushHeaders) res.flushHeaders();
  res.write('retry: 1500\n\n' + ': ' + ' '.repeat(2048) + '\n\n'); // padding defeats proxy/tunnel buffering
  const write = (evt) => { if (res.writableEnded) return; res.write(`data: ${JSON.stringify(evt)}\n\n`); };
  write({ id: 0, t: Date.now(), type: 'snapshot', ...snapshotPayload() });
  for (const e of ring.filter((x) => x.type === 'metrics').slice(-70)) write(e); // pre-fill the charts
  for (const e of bus.replay()) if (e.type !== 'snapshot') write(e);
  const off = bus.on((evt) => {
    if (res.writableNeedDrain && (evt.type === 'traffic' || evt.type === 'metrics')) return; // slow client: shed noisy events
    try { write(evt); } catch (_) { /* socket gone */ }
  });
  const ka = setInterval(() => { try { res.write(': ka\n\n'); } catch (_) { /* ignore */ } }, 5000);
  const done = () => { clearInterval(ka); off(); clients.delete(res); };
  clients.add(res);
  req.on('close', done); res.on('error', done);
}

function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch (_) { res.writeHead(400); return res.end(); }
  if (rel === '/war') rel = '/war.html';
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.resolve(cfg.WEB, '.' + rel);
  if (file !== cfg.WEB && !file.startsWith(cfg.WEB + path.sep)) { res.writeHead(404); return res.end('not found'); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      if (rel === '/index.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end('<!doctype html><title>Lazarus</title><body style="font:16px system-ui;background:#07090d;color:#cfe">Lazarus control plane is running. UI (web/) is not installed yet. <a href="/api/state" style="color:#35f2a1">/api/state</a></body>'); }
      res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found');
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'content-length': st.size, 'cache-control': 'no-cache' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  });
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }

  if (p === '/api/events') return sse(req, res);
  if (p === '/api/poll' && req.method === 'GET') return poll(res, Number(new URL(req.url, 'http://x').searchParams.get('since') ?? -1));
  if (p === '/api/state' && req.method === 'GET') return json(res, 200, snapshotPayload());
  if (p === '/api/commits' && req.method === 'GET') return json(res, 200, sup.commits(50));
  if (p === '/api/config' && req.method === 'GET') {
    return json(res, 200, { mode: healer.getMode(), model: cfg.LLM_MODEL, modelEscalate: cfg.LLM_MODEL_ESCALATE, baseUrl: cfg.LLM_BASE_URL, hasApiKey: !!cfg.FIREWORKS_API_KEY, ports: { api: cfg.PORT_API, frontDoor: cfg.PORT_PROXY, blue: cfg.PORT_BLUE, green: cfg.PORT_GREEN, candidate: cfg.PORT_CANDIDATE, paygate: cfg.PORT_PAYGATE }, shopUrl: process.env.LAZARUS_SHOP_URL || `http://localhost:${cfg.PORT_PROXY}/`, watchMs: cfg.WATCH_MS, paygateMode: paygate.getMode() });
  }
  let m;
  if ((m = p.match(/^\/api\/attack\/([a-z]+)(\/stop)?$/)) && req.method === 'POST') {
    const a = attacks.get(m[1]);
    if (!a) return json(res, 404, { error: 'unknown_attack' });
    if (resetting) return json(res, 409, { error: 'reset_in_progress' });
    const changed = m[2] ? a.stop('stopped') : a.start();
    return json(res, 200, { ok: true, id: a.id, active: a.active, changed });
  }
  if (p === '/api/reset' && req.method === 'POST') {
    try { await doReset(); return json(res, 200, { ok: true }); } catch (err) { return json(res, 500, { error: 'reset_failed', message: err.message }); }
  }
  if (p === '/api/mode' && req.method === 'POST') {
    const body = await readJson(req);
    if (body.mode !== 'live' && body.mode !== 'recorded') return json(res, 400, { error: 'mode must be "live" or "recorded"' });
    if (body.mode === 'live' && !cfg.FIREWORKS_API_KEY) return json(res, 400, { error: 'no_api_key', message: 'FIREWORKS_API_KEY is not configured; staying in recorded mode.' });
    healer.setMode(body.mode);
    bus.emit('mode', { mode: body.mode, model: cfg.LLM_MODEL });
    return json(res, 200, { ok: true, mode: body.mode, model: cfg.LLM_MODEL });
  }
  if ((m = p.match(/^\/api\/report\/([A-Za-z0-9-]+)$/)) && req.method === 'GET') {
    const inc = healer.incident(m[1]);
    if (!inc || !inc.reportMd) { res.writeHead(404, { 'content-type': 'text/plain', ...CORS }); return res.end('report not found'); }
    res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', ...CORS });
    return res.end(inc.reportMd);
  }
  if (p === '/api/presenter/poison' && req.method === 'POST') { healer.armRollbackTest(); return json(res, 200, { ok: true, armed: true }); }
  if (cfg.TEST_HOOKS && p === '/api/_test/rollback-next' && req.method === 'POST') { healer.armRollbackTest(); return json(res, 200, { ok: true }); }
  if (p.startsWith('/api/')) return json(res, 404, { error: 'not_found' });
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, CORS); return res.end(); }
  return serveStatic(req, res, p);
}

function start() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      handle(req, res).catch((err) => { console.error('[api] error', err); try { if (!res.headersSent) json(res, 500, { error: 'internal_error' }); else res.destroy(); } catch (_) { /* ignore */ } });
    });
    server.on('clientError', (e, s) => { try { s.destroy(); } catch (_) { /* ignore */ } });
    server.on('error', reject);
    server.listen(cfg.PORT_API, '0.0.0.0', () => resolve(server));
  });
}

module.exports = { start, doReset, closeClients: () => { for (const r of clients) { try { r.end(); } catch (_) { /* ignore */ } } } };

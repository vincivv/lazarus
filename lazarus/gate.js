'use strict';
// Verification gate: a candidate patch must prove itself before it touches production.
//   unit_tests -> regression_test -> exploit_replay -> traffic_diff -> health_probe
// Everything runs against a throw-away copy of the code on its own port (:7199).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const cfg = require('./config');
const proxy = require('./proxy');
const sup = require('./supervisor');
const evidence = require('./evidence');
const { httpReq, sleep } = require('./util');

// ---------- test runner (process-group kill: a hung regex must never leak CPU) ----------
function runNodeTests(dir, files, timeoutMs) {
  let child = null;
  const promise = new Promise((resolve) => {
    const t0 = Date.now();
    if (!files.length) return resolve({ ok: true, pass: 0, fail: 0, ms: 0, out: '', timedOut: false });
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test' };
    const p = spawn(process.execPath, ['--test', '--test-concurrency=4', ...files], { cwd: dir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', timedOut = false;
    const cap = (c) => { if (out.length < 60000) out += c.toString(); };
    p.stdout.on('data', cap); p.stderr.on('data', cap);
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-p.pid, 'SIGKILL'); } catch (_) { /* gone */ } }, timeoutMs);
    p.on('close', (code) => {
      clearTimeout(timer);
      try { process.kill(-p.pid, 'SIGKILL'); } catch (_) { /* group already gone */ }
      const num = (re) => { const m = out.match(re); return m ? Number(m[1]) : null; };
      const pass = num(/^(?:#|ℹ) pass (\d+)/m), fail = num(/^(?:#|ℹ) fail (\d+)/m);
      resolve({ ok: code === 0 && !timedOut, pass: pass ?? 0, fail: fail ?? (code === 0 ? 0 : 1), ms: Date.now() - t0, out, timedOut });
    });
    p.on('error', () => resolve({ ok: false, pass: 0, fail: 1, ms: Date.now() - t0, out: 'spawn failed', timedOut: false }));
    child = p;
  });
  promise.kill = () => { if (child) { try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { /* gone */ } } };
  return promise;
}

function testFiles(dir) {
  try { return fs.readdirSync(path.join(dir, 'test')).filter((f) => f.endsWith('.test.js')).map((f) => 'test/' + f); } catch (_) { return []; }
}

// ---------- body normalisation for the traffic differential ----------
const VOLATILE = new Set(['t', 'ts', 'uptimeS', 'ms', 'took', 'tookMs', 'generatedAt', 'createdAt', 'rps', 'inflight', 'rssMB', 'heapUsedMB']);
function normalise(text) {
  let s = text;
  try {
    const strip = (v) => {
      if (Array.isArray(v)) return v.map(strip);
      if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v).sort()) if (!VOLATILE.has(k)) o[k] = strip(v[k]); return o; }
      return v;
    };
    s = JSON.stringify(strip(JSON.parse(text)));
  } catch (_) { /* not JSON */ }
  s = s.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<ts>').replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>');
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
}

function benignSamples(excludeUrls) {
  const seen = new Set(excludeUrls);
  const out = [];
  for (const r of [...proxy.ring()].reverse()) {
    if (out.length >= 60) break;
    if (r.method !== 'GET' || r.status !== 200 || proxy.isAttackerIp(r.client) || seen.has(r.url)) continue;
    if (/^\/(_metrics|healthz)|^\/api\/orders/.test(r.url)) continue;
    if (/\.\.|%2e|%2f/i.test(r.url) || r.url.length > 160) continue;
    seen.add(r.url); out.push(r.url);
  }
  const synth = ['/', '/api/products', '/api/products?q=red%20shoes', '/api/products?q=usb-c%20cable', '/api/products?category=Audio', '/api/products?category=Office', '/api/products/p-100', '/api/products/p-120', '/api/products/p-133', '/api/products/nope', '/app.js', '/styles.css', '/api/receipt?file=receipt-1001.txt', '/api/receipt?file=receipt-1007.txt', '/api/receipt?file=missing.txt', '/api/products?q=keyboard', '/api/products?q=coffee&category=Kitchen', '/definitely-not-a-route'];
  for (const u of synth) if (out.length < 60 && !seen.has(u)) { seen.add(u); out.push(u); }
  return out;
}

async function pool(items, n, fn) {
  const results = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; results[k] = await fn(items[k], k); }
  }));
  return results;
}

// ---------- per-category exploit replays ----------
const VERIFIERS = {
  async latency(port, ev) {
    const reqs = ev.captured.length ? ev.captured : [{ method: 'GET', path: '/api/products?q=' + encodeURIComponent('a'.repeat(28) + '!') }];
    const times = [];
    for (const r of reqs.slice(0, 3)) {
      const res = await httpReq({ port, method: r.method, path: r.path, timeout: 2500, headers: { 'x-forwarded-for': '203.0.113.250' } });
      times.push({ ms: res.ms, status: res.status, error: res.error });
      if (res.status === 0 || res.ms > 150) return { pass: false, detail: `hostile input still stalls the event loop: ${res.error ? 'no response in 2.5 s' : res.ms + ' ms'} for ${r.path.slice(0, 60)}${r.path.length > 60 ? '…' : ''}` };
    }
    // the process must still be responsive straight afterwards
    const m = await httpReq({ port, path: '/_metrics', timeout: 1500 });
    let lag = 0; try { lag = JSON.parse(m.body).eventLoopLagMs; } catch (_) { return { pass: false, detail: 'candidate unresponsive after replay' }; }
    if (lag > 150) return { pass: false, detail: `event-loop lag ${lag} ms after replay` };
    const worst = Math.max(...times.map((t) => t.ms));
    return { pass: true, detail: `${times.length} captured attacker request(s) answered in ≤${Math.max(1, Math.round(worst))} ms (HTTP ${[...new Set(times.map((t) => t.status))].join('/')}), loop lag ${lag} ms` };
  },
  async memory(port, ev) {
    const tpl = ev.captured.length ? ev.captured[0].path : '/api/products?q=shoes&utm_session=' + crypto.randomUUID();
    const before = JSON.parse((await httpReq({ port, path: '/_metrics', timeout: 2000 })).body || '{}');
    const N = 2500;
    const urls = Array.from({ length: N }, () => evidence.variant(tpl));
    let answered = 0;
    await pool(urls, 40, async (u) => { const r = await httpReq({ port, path: u, timeout: 5000, maxBody: 256, headers: { 'x-forwarded-for': '203.0.113.251' } }); if (r.status > 0) answered++; });
    const after = JSON.parse((await httpReq({ port, path: '/_metrics', timeout: 3000 })).body || '{}');
    const growth = (after.heapUsedMB || 0) - (before.heapUsedMB || 0);
    const cache = after.cacheSize || 0;
    if (answered < N * 0.9) return { pass: false, detail: `only ${answered}/${N} replayed requests were answered` };
    if (cache > 1000 || growth > 70) return { pass: false, detail: `${N} unique-URL requests grew the cache to ${cache} entries (+${Math.round(growth)} MB heap) — still unbounded` };
    return { pass: true, detail: `${N} unique-URL requests replayed: cache held at ${cache} entries, heap +${Math.max(0, Math.round(growth))} MB` };
  },
  async data(port, ev) {
    const body = ev.captured.length ? ev.captured[0].body : JSON.stringify({ email: 'gate@example.com', items: [{ id: 'p-100', qty: 1 }], card: { last4: '4242', token: 'tok_gate' } });
    const bad = [];
    let ok = 0;
    for (let i = 0; i < 3; i++) {
      const r = await httpReq({ port, method: 'POST', path: '/api/checkout', body, timeout: 4000, headers: { 'x-forwarded-for': '198.51.100.250' } });
      let j = null; try { j = JSON.parse(r.body); } catch (_) { /* leave null */ }
      if (r.status !== 200 || !j || !Number.isFinite(j.total) || j.total <= 0) { bad.push(`HTTP ${r.status} total=${j && j.total}`); continue; }
      const o = await httpReq({ port, path: '/api/orders/' + encodeURIComponent(j.orderId), timeout: 2000 });
      let oj = null; try { oj = JSON.parse(o.body); } catch (_) { /* leave null */ }
      if (!oj || !Number.isFinite(oj.totalCents) || oj.totalCents !== oj.cartCents) bad.push(`order ${j.orderId} stored total ${oj && oj.totalCents} != cart ${oj && oj.cartCents}`);
      else ok++;
    }
    if (bad.length) return { pass: false, detail: `replayed checkout still produces bad orders: ${bad[0]}` };
    return { pass: true, detail: `3 replayed checkouts against the drifted provider: totals correct and stored consistently` };
  },
  async security(port, ev) {
    const reqs = ev.captured.length ? ev.captured : [{ method: 'GET', path: '/api/receipt?file=../../.env' }];
    let blocked = 0;
    for (const r of reqs.slice(0, 8)) {
      const res = await httpReq({ port, method: 'GET', path: r.path, timeout: 2500, headers: { 'x-forwarded-for': '203.0.113.252' } });
      const leak = res.status === 200 && (res.body.includes(cfg.CANARY) || /root:.*:0:0:|NW_[A-Z_]+=|"name"\s*:\s*"/.test(res.body) || /createApp|require\(/.test(res.body));
      if (res.status === 200 || leak) return { pass: false, detail: `${r.path} still served (HTTP ${res.status}${leak ? ', sensitive content returned' : ''})` };
      blocked++;
    }
    const sane = await httpReq({ port, path: '/api/receipt?file=receipt-1001.txt', timeout: 2000 });
    if (sane.status !== 200) return { pass: false, detail: `legitimate receipt request broke (HTTP ${sane.status})` };
    return { pass: true, detail: `${blocked} captured traversal probes rejected, legitimate receipts still served` };
  },
};

// Quick re-run used by the watch stage against the live slot.
async function quickExploit(category, port, ev) {
  try { return await VERIFIERS[category](port, category === 'memory' ? { ...ev, captured: ev.captured.slice(0, 1) } : ev); }
  catch (err) { return { pass: false, detail: 'verifier crashed: ' + err.message }; }
}

async function trafficDiff(oldPort, newPort, urls) {
  let same = 0; const diffs = [];
  await pool(urls, 6, async (u) => {
    const [a, b] = await Promise.all([httpReq({ port: oldPort, path: u, timeout: 3000 }), httpReq({ port: newPort, path: u, timeout: 3000 })]);
    if (a.status === 0 || b.status === 0) { if (a.status === b.status) same++; else diffs.push(`${u}: ${a.status} vs ${b.status}`); return; }
    if (a.status === b.status && normalise(a.body) === normalise(b.body)) same++;
    else diffs.push(`${u}: ${a.status}/${b.status}${a.status === b.status ? ' body differs' : ''}`);
  });
  return { same, total: urls.length, diffs };
}

// ---------- the gate ----------
// ctx: { candDir, baseDir, test, category, ev, emit(check,status,detail,ms), isCancelled() }
async function run(ctx) {
  const { candDir, baseDir, test, category, ev, emit } = ctx;
  const checks = [];
  const fail = (check, detail, ms) => { emit(check, 'fail', detail, ms); checks.push({ check, status: 'fail', detail }); return { passed: false, reason: `${check}: ${detail}`, failedCheck: check, checks }; };
  const pass = (check, detail, ms, status = 'pass') => { emit(check, status, detail, ms); checks.push({ check, status, detail }); };

  // kick off the slow things in parallel; report them in order
  const existing = testFiles(candDir).filter((f) => !/regression-/.test(f));
  const pUnit = runNodeTests(candDir, existing, 40000);
  const pNew = runNodeTests(candDir, [test.file], 20000);
  const pOld = runNodeTests(baseDir, [test.file], 12000);
  const pCand = sup.startCandidate(candDir);
  let cand = null;
  const cleanup = async () => { pOld.kill(); pUnit.kill(); pNew.kill(); try { if (cand) await cand.kill(); else (await pCand).kill(); } catch (_) { /* ignore */ } };

  try {
    emit('unit_tests', 'running', `node --test ${existing.length} file(s)`);
    const u = await pUnit;
    if (!u.ok) return await cleanupAnd(fail('unit_tests', `${u.fail || 'some'} test(s) failing${u.timedOut ? ' (timed out)' : ''}: ${firstFailure(u.out)}`, u.ms));
    pass('unit_tests', `${u.pass} passed, 0 failed`, u.ms);
    if (ctx.isCancelled()) return await cleanupAnd({ passed: false, reason: 'cancelled', checks });

    emit('regression_test', 'running', test.file);
    const rn = await pNew;
    // the old code may hang forever on the exploit (that is the point); give it a short grace period, then kill it
    const ro = await Promise.race([pOld, sleep(1800).then(() => { pOld.kill(); return { ok: false, timedOut: true, out: '' }; })]);
    if (!rn.ok) return await cleanupAnd(fail('regression_test', `new regression test fails on the candidate: ${firstFailure(rn.out)}`, rn.ms));
    if (ro.ok) pass('regression_test', `passes on candidate, but also passes on the old code (does not reproduce the bug)`, rn.ms, 'warn');
    else pass('regression_test', `fails on old code${ro.timedOut ? ' (hangs)' : ''}, passes on candidate`, rn.ms);
    if (ctx.isCancelled()) return await cleanupAnd({ passed: false, reason: 'cancelled', checks });

    emit('exploit_replay', 'running', `replaying captured ${category} exploit against candidate :${cfg.PORT_CANDIDATE}`);
    cand = await pCand;
    if (!cand.healthy) return await cleanupAnd(fail('exploit_replay', 'candidate process failed to boot', 0));
    const t1 = Date.now();
    let ex;
    try { ex = await VERIFIERS[category](cfg.PORT_CANDIDATE, ev); } catch (err) { ex = { pass: false, detail: 'verifier crashed: ' + err.message }; }
    if (!ex.pass) return await cleanupAnd(fail('exploit_replay', ex.detail, Date.now() - t1));
    pass('exploit_replay', ex.detail, Date.now() - t1);

    emit('traffic_diff', 'running', 'replaying sampled production traffic against old vs candidate');
    const t2 = Date.now();
    const urls = benignSamples(ev.captured.map((c) => c.path));
    const d = await trafficDiff(sup.activePort(), cfg.PORT_CANDIDATE, urls);
    const tolerated = Math.max(1, Math.floor(d.total * 0.03));
    if (d.diffs.length > tolerated) return await cleanupAnd(fail('traffic_diff', `${d.diffs.length}/${d.total} responses differ from production: ${d.diffs.slice(0, 2).join('; ')}`, Date.now() - t2));
    pass('traffic_diff', `${d.same}/${d.total} sampled requests identical (status + normalised body)`, Date.now() - t2);

    emit('health_probe', 'running', 'candidate /healthz + /_metrics');
    const t3 = Date.now();
    let healthy = 0, lag = 0;
    for (let i = 0; i < 3; i++) {
      const h = await httpReq({ port: cfg.PORT_CANDIDATE, path: '/healthz', timeout: 800 });
      const m = await httpReq({ port: cfg.PORT_CANDIDATE, path: '/_metrics', timeout: 800 });
      try { if (h.status === 200 && JSON.parse(h.body).ok && m.status === 200) { healthy++; lag = Math.max(lag, JSON.parse(m.body).eventLoopLagMs); } } catch (_) { /* unhealthy */ }
      await sleep(120);
    }
    if (healthy < 3 || lag > 100) return await cleanupAnd(fail('health_probe', `candidate unhealthy (${healthy}/3 probes ok, lag ${lag} ms)`, Date.now() - t3));
    pass('health_probe', '3/3 probes ok, event-loop lag ' + lag + ' ms', Date.now() - t3);
    await cleanup();
    return { passed: true, reason: 'all checks passed', checks };
  } catch (err) {
    await cleanup();
    return { passed: false, reason: 'gate crashed: ' + err.message, checks };
  }

  async function cleanupAnd(result) { await cleanup(); return result; }
}

function firstFailure(out) {
  const lines = String(out || '').split('\n');
  const i = lines.findIndex((l) => /not ok|✖|failureType|AssertionError|Error:/.test(l));
  return (i >= 0 ? lines.slice(i, i + 3).map((l) => l.trim()).filter(Boolean).join(' ') : lines.filter(Boolean).slice(-2).join(' ')).slice(0, 220);
}

module.exports = { run, quickExploit, runNodeTests, normalise, benignSamples, trafficDiff, testFiles };

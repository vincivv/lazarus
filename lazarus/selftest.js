#!/usr/bin/env node
'use strict';
// End-to-end self test: boots the whole system (child process), unleashes all 4 incidents one after another,
// asserts each is detected, contained, patched, verified, promoted and resolved, then checks reset,
// the rollback path and that no child processes are left behind.
//   node lazarus/selftest.js            recorded brain (offline, deterministic)
//   node lazarus/selftest.js --live     use the configured live LLM (needs FIREWORKS_API_KEY)
//   options: --only=redos,traversal  --skip-rollback  --keep
const http = require('http');
const path = require('path');
const { spawn, execSync } = require('child_process');

const args = process.argv.slice(2);
const LIVE = args.includes('--live') || process.env.LAZARUS_MODE === 'live';
const ONLY = (args.find((a) => a.startsWith('--only=')) || '').slice(7).split(',').filter(Boolean);
const API = Number(process.env.LAZARUS_PORT || 7010);
const FRONT = Number(process.env.LAZARUS_PROXY_PORT || 7001);
const INCIDENTS = [
  { attack: 'redos', category: 'latency' },
  { attack: 'cachebomb', category: 'memory' },
  { attack: 'schemadrift', category: 'data' },
  { attack: 'traversal', category: 'security' },
].filter((i) => !ONLY.length || ONLY.includes(i.attack));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const ok = (cond, msg) => { if (cond) console.log('  \x1b[32mPASS\x1b[0m ' + msg); else { failures++; console.log('  \x1b[31mFAIL\x1b[0m ' + msg); } return !!cond; };

function req(port, method, p, { body, headers = {}, timeout = 8000 } = {}) {
  return new Promise((resolve) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...headers, ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) }, timeout }, (res) => {
      let s = ''; res.on('data', (c) => { s += c; }); res.on('end', () => resolve({ status: res.statusCode, body: s, ms: Date.now() - t0 }));
    });
    const t0 = Date.now();
    r.on('timeout', () => { r.destroy(); resolve({ status: 0, body: '', ms: Date.now() - t0 }); });
    r.on('error', () => resolve({ status: 0, body: '', ms: Date.now() - t0 }));
    r.end(data || undefined);
  });
}

const events = [];
const waiters = [];
function connectSse() {
  const r = http.get({ host: '127.0.0.1', port: API, path: '/api/events' }, (res) => {
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf('\n\n')) !== -1) {
        const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        const line = chunk.split('\n').find((l) => l.startsWith('data:'));
        if (!line) continue;
        try { const e = JSON.parse(line.slice(5)); e._rx = Date.now(); events.push(e); for (const w of waiters.slice()) w(e); } catch (_) { /* ignore */ }
      }
    });
  });
  r.on('error', () => {});
  return r;
}
function waitFor(pred, ms, label) {
  const hit = events.find(pred);
  if (hit) return Promise.resolve(hit);
  return new Promise((resolve) => {
    const t = setTimeout(() => { waiters.splice(waiters.indexOf(fn), 1); resolve(null); }, ms);
    const fn = (e) => { if (pred(e)) { clearTimeout(t); waiters.splice(waiters.indexOf(fn), 1); resolve(e); } };
    waiters.push(fn);
  });
}

async function runIncident({ attack, category }) {
  console.log(`\n=== ${attack} (${category}) ===`);
  const from = events.length;
  const since = (pred) => events.slice(from).filter(pred);
  const t0 = Date.now();
  const r = await req(API, 'POST', `/api/attack/${attack}`);
  ok(r.status === 200, `attack launched (HTTP ${r.status})`);
  const open = await waitFor((e) => e._rx >= t0 && e.type === 'incident.open' && e.category === category, 25000);
  if (!ok(open, `incident.open (${category}) detected from telemetry${open ? ` in ${Math.round((open._rx - t0) / 100) / 10} s, ttd ${open.ttdMs} ms` : ''}`)) return false;
  const id = open.incidentId;
  const done = await waitFor((e) => e._rx >= t0 && (e.type === 'incident.resolved' || e.type === 'incident.failed') && e.incidentId === id, LIVE ? 240000 : 120000);
  const resolved = done && done.type === 'incident.resolved' ? done : null;
  if (!ok(resolved, `incident resolved${resolved ? ` in ${(resolved.timings.totalMs / 1000).toFixed(1)} s (${resolved.attempts} attempt(s), model ${resolved.model})` : done ? ': FAILED ' + done.reason : ': timed out'}`)) { await req(API, 'POST', `/api/attack/${attack}/stop`); return false; }
  const evs = since((e) => e.incidentId === id);
  const types = new Set(evs.map((e) => e.type));
  ok(['contain', 'llm.start', 'llm.done', 'diagnosis', 'patch', 'gate.check', 'gate.result', 'deploy', 'report'].every((t) => types.has(t)), 'full event trail present (contain, llm, diagnosis, patch, gate, deploy, report)');
  const stages = evs.filter((e) => e.type === 'incident.stage' && e.status === 'done').map((e) => e.stage);
  ok(['detect', 'contain', 'diagnose', 'patch', 'verify', 'promote', 'watch', 'resolved'].every((s) => stages.includes(s)), 'all 8 pipeline stages completed');
  const contain = evs.filter((e) => e.type === 'contain');
  console.log('      containment: ' + contain.map((c) => `${c.action}(${c.target})`).join(', '));
  const rejected = evs.filter((e) => e.type === 'gate.result' && !e.passed);
  if (category === 'latency' && !LIVE) ok(rejected.length >= 1, `gate genuinely rejected the first insufficient patch (${rejected.map((g) => g.reason.slice(0, 90)).join(' | ')})`);
  ok(!!resolved.commit && /^fix\(/.test(resolved.commit.message), `fix committed: ${resolved.commit && resolved.commit.sha} "${resolved.commit && resolved.commit.message}"`);
  const rep = await req(API, 'GET', `/api/report/${id}`);
  ok(rep.status === 200 && rep.body.includes('Postmortem'), 'postmortem report served');
  ok(resolved.timings.totalMs > 0 && resolved.timings.totalMs < (LIVE ? 180000 : 60000), `MTTR ${(resolved.timings.totalMs / 1000).toFixed(1)} s (detect ${resolved.timings.detectMs} ms, contain ${resolved.timings.containMs} ms, diagnose ${resolved.timings.diagnoseMs} ms, verify ${resolved.timings.verifyMs} ms, deploy ${resolved.timings.deployMs} ms)`);
  console.log('      impact: ' + JSON.stringify(resolved.impact));

  // post-conditions: serving healthy traffic, exploit no longer works
  await req(API, 'POST', `/api/attack/${attack}/stop`);
  await sleep(600);
  const shop = await req(FRONT, 'GET', '/api/products?q=red%20shoes', { headers: { 'x-forwarded-for': '198.51.100.9' } });
  ok(shop.status === 200 && shop.ms < 500, `shop healthy after fix (HTTP ${shop.status}, ${shop.ms} ms)`);
  const fresh = { 'x-forwarded-for': '203.0.113.201' };
  if (category === 'latency') { const e = await req(FRONT, 'GET', '/api/products?q=' + encodeURIComponent('a'.repeat(26) + '!'), { headers: fresh, timeout: 4000 }); ok(e.status === 400 && e.ms < 300, `exploit neutralised (HTTP ${e.status} in ${e.ms} ms)`); }
  if (category === 'security') { const e = await req(FRONT, 'GET', '/api/receipt?file=../../.env', { headers: fresh }); ok(e.status !== 200 && !e.body.includes('nw_live_sk_'), `exploit neutralised (HTTP ${e.status})`); }
  if (category === 'data') {
    const e = await req(FRONT, 'POST', '/api/checkout', { headers: { 'x-forwarded-for': '198.51.100.10' }, body: { email: 'st@example.com', items: [{ id: 'p-110', qty: 2 }], card: { last4: '4242', token: 'tok_st' } } });
    let j = {}; try { j = JSON.parse(e.body); } catch (_) { /* leave */ }
    ok(e.status === 200 && Number.isFinite(j.total) && j.total > 0, `checkout works against drifted provider (total ${j.total})`);
  }
  if (category === 'memory') { const m = [...events].reverse().find((e) => e.type === 'metrics'); ok(m && m.cacheSize < 1000 && m.heapMB < 250, `memory back to normal (cache ${m && m.cacheSize}, heap ${m && Math.round(m.heapMB)} MB)`); }
  const health = await req(API, 'GET', '/api/state');
  let st = {}; try { st = JSON.parse(health.body); } catch (_) { /* ignore */ }
  ok(st.incident === null && st.stats.incidentsResolved >= 1, `state: no open incident, ${st.stats && st.stats.incidentsResolved} resolved, ${st.commits && st.commits.length} commit(s)`);
  return true;
}

function lsofPorts() { try { return execSync("lsof -nP -iTCP:7020-7300 -sTCP:LISTEN 2>/dev/null | grep -E ':(7101|7102|7199|7300)' || true", { encoding: 'utf8' }).trim(); } catch (_) { return ''; } }

async function main() {
  console.log(`LAZARUS selftest (${LIVE ? 'LIVE' : 'recorded'} brain) api:${API} front:${FRONT}`);
  const env = { ...process.env, LAZARUS_TEST_HOOKS: '1', LAZARUS_MODE: LIVE ? 'live' : 'recorded' };
  const child = spawn(process.execPath, [path.join(__dirname, 'index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (c) => { out += c; }); child.stderr.on('data', (c) => { out += c; });
  let exited = false; child.on('exit', () => { exited = true; });
  let sse = null;
  try {
    let up = false;
    for (let i = 0; i < 60 && !exited; i++) { const r = await req(API, 'GET', '/api/state', { timeout: 1000 }); if (r.status === 200) { up = true; break; } await sleep(250); }
    if (!ok(up, 'control plane booted')) throw new Error('boot failed:\n' + out);
    sse = connectSse();
    await sleep(3500);
    const s0 = JSON.parse((await req(API, 'GET', '/api/state')).body);
    ok(s0.health === 'green' && s0.incident === null, `baseline healthy (health ${s0.health}, mode ${s0.mode})`);
    ok(events.some((e) => e.type === 'traffic'), 'customer traffic flowing through the front door');
    ok(events.some((e) => e.type === 'metrics'), 'metrics streaming at 1 Hz');

    for (let i = 0; i < INCIDENTS.length; i++) {
      await runIncident(INCIDENTS[i]);
      if (i < INCIDENTS.length - 1) await sleep(9500); // detector cooldown
    }

    console.log('\n=== reset ===');
    const rr = await req(API, 'POST', '/api/reset', { timeout: 30000 });
    ok(rr.status === 200, `POST /api/reset (HTTP ${rr.status})`);
    await sleep(800);
    const s1 = JSON.parse((await req(API, 'GET', '/api/state')).body);
    ok(s1.incidents.length === 0 && s1.incident === null && s1.commits.length === 1 && s1.blocked.length === 0 && s1.activeSlot === 'blue', 'baseline restored (no incidents, 1 commit, blocklist empty, blue active)');
    const cfgr = JSON.parse((await req(API, 'GET', '/api/config')).body);
    ok(cfgr.paygateMode === 'v1', 'PayGate back to v1');

    if (!args.includes('--skip-rollback') && !LIVE) {
      console.log('\n=== rollback path (bad patch that regresses in the watch window) ===');
      await sleep(3500);
      await req(API, 'POST', '/api/_test/rollback-next');
      const from = events.length;
      const t0 = Date.now();
      await req(API, 'POST', '/api/attack/traversal');
      const open = await waitFor((e) => e._rx >= t0 && e.type === 'incident.open', 25000);
      ok(open, 'incident opened');
      const rb = open && await waitFor((e) => e.type === 'incident.rolled_back' && e.incidentId === open.incidentId, 90000);
      ok(rb, `watch caught the regression and rolled back: ${rb && rb.reason}`);
      const fin = open && await waitFor((e) => e.type === 'incident.resolved' && e.incidentId === open.incidentId, 120000);
      ok(fin && fin.attempts === 2, `incident resolved on the retry (attempts ${fin && fin.attempts})`);
      const cm = JSON.parse((await req(API, 'GET', '/api/commits')).body);
      ok(cm.some((c) => /^Revert/.test(c.message)) && cm.some((c) => /^fix\(security\)/.test(c.message)), `git history shows fix, revert, fix again (${cm.length} commits)`);
      const shop = await req(FRONT, 'GET', '/api/products', { headers: { 'x-forwarded-for': '198.51.100.9' } });
      ok(shop.status === 200, 'shop healthy after rollback + retry');
      await req(API, 'POST', '/api/attack/traversal/stop');
    }
  } catch (err) {
    failures++;
    console.log('\n\x1b[31mselftest error:\x1b[0m ' + err.message);
  } finally {
    console.log('\n=== shutdown ===');
    if (sse) sse.destroy();
    if (!args.includes('--keep')) {
      child.kill('SIGTERM');
      for (let i = 0; i < 40 && !exited; i++) await sleep(150);
      ok(exited, 'control plane exited on SIGTERM');
      await sleep(300);
      const left = lsofPorts();
      ok(!left, 'no orphan child processes left on 7101/7102/7199/7300' + (left ? '\n' + left : ''));
      if (!exited) child.kill('SIGKILL');
    }
    if (failures) console.log('\n--- control plane output (tail) ---\n' + out.split('\n').slice(-40).join('\n'));
    console.log(failures ? `\n\x1b[31m${failures} check(s) FAILED\x1b[0m` : '\n\x1b[32mALL CHECKS PASSED\x1b[0m');
    process.exit(failures ? 1 : 0);
  }
}
main();

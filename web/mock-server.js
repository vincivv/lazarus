#!/usr/bin/env node
/* LAZARUS dev mock — serves web/ on :7000 and plays a scripted, spec-shaped SSE sequence.
 * Run:  node web/mock-server.js            (UI + API + SSE on :7000)
 *       node web/mock-server.js --shop     (also a tiny fake storefront on :7001 for the iframe)
 * Shapes follow SPEC.md section 3/4 exactly. Real backend replaces this 1:1.
 * Speed up for testing: MOCK_SPEED=2 node web/mock-server.js
 */
const http = require('http'), fs = require('fs'), path = require('path');
const PORT = +process.env.PORT || 7000;
const SPEED = +process.env.MOCK_SPEED || 1;
const ROOT = __dirname;
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };

const ATTACKS = [
  { id: 'redos', name: 'ReDoS Search', blurb: 'One crafted query freezes the event loop', severity: 'critical', icon: 'hourglass' },
  { id: 'cachebomb', name: 'Cache Bomb', blurb: '400 req/s of unique URLs eat all memory', severity: 'high', icon: 'bomb' },
  { id: 'schemadrift', name: 'Silent Schema Drift', blurb: 'Payments API changes shape. HTTP stays 200', severity: 'high', icon: 'drift' },
  { id: 'traversal', name: 'Path Traversal', blurb: 'Probes ../../.env to steal secrets', severity: 'critical', icon: 'key' },
];

/* ---------------- scenario content ---------------- */
const SC = {
  redos: {
    category: 'latency', severity: 'critical', title: 'Event loop blocked — p99 lag 1.8 s', attacker: '203.0.113.47',
    signals: [{ label: 'event-loop lag p99', value: 1840, unit: 'ms' }, { label: 'p95 latency', value: 3210, unit: 'ms' }, { label: 'health probe', value: 'timeout' }],
    contain: [{ action: 'block_ip', target: '203.0.113.47', detail: '9 slow requests/s from a single client' }],
    analysis1: `The event loop is saturated by a single route. Slowest requests are all GET /api/products?q=aaaa…! — 28 repeated chars then "!".\nThe query validator in the search handler backtracks exponentially on non-matching input.\nQuick mitigation: cap the query length.\n`,
    patch1: { file: 'src/search.js', diff: `@@ -12,6 +12,9 @@ function search(q, opts) {\n   const term = String(q || '').trim();\n+  if (term.length > 64) {\n+    return { status: 400, error: 'query too long' };\n+  }\n   if (!TERM_RE.test(term)) {\n     return { status: 400, error: 'invalid search term' };\n   }` },
    reject: 'exploit replay still blocks the loop for 1,840 ms (28-char payload fits under the cap)',
    analysis2: `Length cap is not enough: the payload is 29 chars, under 64. The regex /^([a-z0-9]+[ \\-_]?)+$/i has nested quantifiers — catastrophic backtracking.\nReplace with a linear-time pattern and keep the cap as defence in depth.\n`,
    rootCause: 'Nested quantifier in search term validator causes catastrophic backtracking (ReDoS)',
    summary: 'Replace backtracking regex with linear-time validator, cap query length at 64',
    patch2: { file: 'src/search.js', diff: `@@ -3,7 +3,7 @@\n const MAX_TERM = 64;\n-const TERM_RE = /^([a-z0-9]+[ \\-_]?)+$/i;\n+const TERM_RE = /^[a-z0-9][a-z0-9 _-]*$/i;\n \n@@ -12,6 +12,9 @@ function search(q, opts) {\n   const term = String(q || '').trim();\n+  if (term.length > MAX_TERM) return { status: 400, error: 'query too long' };\n   if (!TERM_RE.test(term)) {\n     return { status: 400, error: 'invalid search term' };` },
    test: { file: 'test/regression-redos.test.js', content: `const test = require('node:test');\nconst assert = require('node:assert');\nconst { search } = require('../src/search');\n\ntest('hostile search term returns quickly', () => {\n  const t0 = Date.now();\n  const r = search('a'.repeat(29) + '!', {});\n  assert.strictEqual(r.status, 400);\n  assert.ok(Date.now() - t0 < 50);\n});` },
    gate2: { exploit: 'payload rejected in 0.4 ms, loop lag 3 ms', traffic: '60/60 benign requests identical' },
    commit: 'fix(latency): linear-time search validator, cap query length',
    model1: 'accounts/fireworks/models/glm-5p3', model2: 'accounts/fireworks/models/kimi-k2p5',
  },
  cachebomb: {
    category: 'memory', severity: 'high', title: 'Heap growing 40 MB/s — search cache unbounded', attacker: '203.0.113.88',
    signals: [{ label: 'heap growth', value: 41, unit: 'MB/s' }, { label: 'cache entries', value: 1612 }, { label: 'unique URLs / min', value: 21400 }],
    contain: [{ action: 'block_ip', target: '203.0.113.88', detail: '2 clients, 380 unique URLs per second' }, { action: 'shed_route', target: 'GET /api/products', detail: 'non-cached search shed until patch ships' }],
    analysis1: `Heap climbs linearly while cacheSize explodes. Every request carries a unique utm_session parameter.\nThe results cache is keyed by the full URL and has neither a size bound nor a TTL, and each entry holds ~40 KB of pre-rendered HTML.\nFix: key on normalized (q, category), add LRU bound and TTL.\n`,
    rootCause: 'Search cache keyed by full URL with no eviction — attacker-controlled keys grow it without bound',
    summary: 'Normalize cache key to (q, category); bounded LRU (500 entries) with 60 s TTL',
    patch2: { file: 'src/search.js', diff: `@@ -1,10 +1,26 @@\n-const cache = new Map();\n+const MAX_ENTRIES = 500;\n+const TTL_MS = 60_000;\n+const cache = new Map();\n+\n+function cacheKey(q, category) {\n+  return JSON.stringify([String(q || '').toLowerCase(), category || '']);\n+}\n+\n+function remember(key, value) {\n+  if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value);\n+  cache.set(key, { value, at: Date.now() });\n+}\n@@ -31,7 +47,7 @@ function handle(req, res, url) {\n-  const key = req.url;\n+  const key = cacheKey(url.searchParams.get('q'), url.searchParams.get('category'));` },
    test: { file: 'test/regression-cachebomb.test.js', content: `const test = require('node:test');\nconst assert = require('node:assert');\nconst { stats, handleSearch } = require('../src/search');\n\ntest('cache stays bounded under unique-url flood', () => {\n  for (let i = 0; i < 5000; i++) handleSearch('red shoes', { utm_session: String(i) });\n  assert.ok(stats().cacheSize <= 500);\n});` },
    gate2: { exploit: '5,000 unique URLs: heap +3.1 MB, cache 500/500', traffic: '60/60 benign requests identical' },
    commit: 'fix(memory): bound search cache, normalize cache key', model1: 'accounts/fireworks/models/glm-5p3',
  },
  schemadrift: {
    category: 'data', severity: 'high', title: 'Orders stored with null totals — HTTP still 200', attacker: null,
    signals: [{ label: 'orders with null total', value: 14 }, { label: 'charge amount parsed', value: 'undefined' }, { label: 'HTTP error rate', value: '0.0', unit: '%' }],
    contain: [{ action: 'quarantine_orders', target: '14 orders', detail: 'held for reconciliation, customers not charged twice' }],
    analysis1: `Charge responses from PayGate no longer contain amount_cents; the body now has api_version 2026-12-01 and nests the value under charge.amount.value.\nCheckout reads res.amount_cents only, so chargedCents is undefined and orders are stored with a null total while the HTTP status stays 200.\nFix: tolerant reader for both shapes; fail loudly if neither parses.\n`,
    rootCause: 'Payment provider changed response schema; checkout parses only the old amount_cents field',
    summary: 'Tolerant charge reader (v1 + v2 shapes); reject order loudly if amount unparseable',
    patch2: { file: 'src/checkout.js', diff: `@@ -41,8 +41,18 @@ async function charge(order) {\n   const res = await paygate.post('/v1/charges', body);\n-  const chargedCents = res.amount_cents;\n+  const chargedCents = readAmount(res);\n+  if (!Number.isFinite(chargedCents)) {\n+    throw new CheckoutError('unparseable charge response', 502);\n+  }\n@@ +1,9 @@\n+// v1: { amount_cents }   v2: { charge: { amount: { value } } }\n+function readAmount(res) {\n+  if (Number.isFinite(res.amount_cents)) return res.amount_cents;\n+  const v = res.charge && res.charge.amount && res.charge.amount.value;\n+  return Number.isFinite(v) ? v : NaN;\n+}` },
    test: { file: 'test/regression-schemadrift.test.js', content: `const test = require('node:test');\nconst assert = require('node:assert');\nconst { readAmount } = require('../src/checkout');\n\ntest('reads both v1 and v2 charge shapes', () => {\n  assert.strictEqual(readAmount({ amount_cents: 4999 }), 4999);\n  assert.strictEqual(readAmount({ charge: { amount: { value: 4999 } } }), 4999);\n  assert.ok(Number.isNaN(readAmount({})));\n});` },
    gate2: { exploit: 'v2 replay: 20/20 orders priced correctly', traffic: '58/60 identical (2 volatile ids ignored)' },
    commit: 'fix(data): tolerant PayGate reader, fail loudly on unparseable amount', model1: 'accounts/fireworks/models/glm-5p3',
  },
  traversal: {
    category: 'security', severity: 'critical', title: 'Secret file served via receipt endpoint', attacker: '203.0.113.12',
    signals: [{ label: 'receipt path outside data/receipts', value: '../../.env' }, { label: 'canary token in response', value: 'nw_live_sk_c4n4ry' }, { label: 'probes / s', value: 4 }],
    contain: [{ action: 'block_ip', target: '203.0.113.12', detail: 'path traversal probes, 3 variants' }, { action: 'rotate_secret', target: 'NW_SESSION_SECRET', detail: 'leaked key rotated, sessions re-issued' }],
    analysis1: `Receipt log lines show resolved paths outside data/receipts — ../../.env resolved to the app root and returned 200 with the canary secret.\nreceipts.js joins the user-supplied file name onto the receipts directory without checking containment.\nFix: resolve, verify prefix, reject otherwise.\n`,
    rootCause: 'Unvalidated path.join on user-supplied filename allows reading files outside the receipts directory',
    summary: 'Resolve path and enforce containment inside data/receipts, reject with 400',
    patch2: { file: 'src/receipts.js', diff: `@@ -9,7 +9,12 @@ function readReceipt(file) {\n-  const full = path.join(RECEIPTS_DIR, file);\n+  const full = path.resolve(RECEIPTS_DIR, String(file || ''));\n+  if (full !== RECEIPTS_DIR && !full.startsWith(RECEIPTS_DIR + path.sep)) {\n+    const err = new Error('invalid receipt name');\n+    err.status = 400;\n+    throw err;\n+  }\n   return fs.readFileSync(full, 'utf8');` },
    test: { file: 'test/regression-traversal.test.js', content: `const test = require('node:test');\nconst assert = require('node:assert');\nconst { readReceipt } = require('../src/receipts');\n\ntest('rejects paths that escape the receipts dir', () => {\n  for (const f of ['../../.env', '..%2f..%2f.env', '/etc/passwd'])\n    assert.throws(() => readReceipt(f));\n});` },
    gate2: { exploit: '3/3 traversal probes rejected, no canary in output', traffic: '60/60 benign requests identical' },
    commit: 'fix(security): enforce receipt path containment', model1: 'accounts/fireworks/models/glm-5p3',
  },
};

/* ---------------- state ---------------- */
let S, seq = 0, incSeq = 0, runId = 0;
const clients = new Set();
const ring = [], mring = [], tring = [];
const reports = {};
function freshState() {
  return { mode: 'recorded', model: 'auto', activeSlot: 'blue', health: 'green', incident: null, incidents: [], commits: [{ sha: 'a41c9e0', message: 'Northwind Checkout v1.0.0', t: Date.now() - 3600e3 }], blocked: [], stats: { incidentsResolved: 0, avgMttrMs: 0 }, activeAttacks: {} };
}
S = freshState();
const snapshot = () => ({ mode: S.mode, model: S.model, activeSlot: S.activeSlot, health: S.health, attacks: ATTACKS, incident: S.incident, incidents: S.incidents, commits: S.commits, blocked: S.blocked, stats: S.stats });

function emit(type, payload = {}) {
  const ev = { id: ++seq, t: Date.now(), type, ...payload };
  const line = `data: ${JSON.stringify(ev)}\n\n`;
  for (const c of clients) c.write(line);
  if (type === 'metrics') { mring.push(ev); if (mring.length > 60) mring.shift(); }
  else if (type === 'traffic') { tring.push(ev); if (tring.length > 40) tring.shift(); }
  else { ring.push(ev); if (ring.length > 300) ring.shift(); }
  return ev;
}
const sleep = ms => new Promise(r => setTimeout(r, ms / SPEED));
const rnd = (a, b) => a + Math.random() * (b - a);
const pick = a => a[Math.floor(Math.random() * a.length)];

/* ---------------- metrics simulation ---------------- */
const sim = { lag: 6, p50: 22, p95: 70, err: 0.002, rps: 16, heap: 62, cache: 40, rss: 118, orders: 1204,
  tgt: { lag: 6, p95: 70, err: 0.002, rps: 16 }, growth: 0, cacheRate: 0, heapExtra: 0, cacheExtra: 0, force: null };
function lerp(a, b, k) { return a + (b - a) * k; }
function tickMetrics() {
  const g = sim.tgt;
  sim.lag = lerp(sim.lag, g.lag, 0.45); sim.p95 = lerp(sim.p95, g.p95, 0.4); sim.err = lerp(sim.err, g.err, 0.4); sim.rps = lerp(sim.rps, g.rps, 0.4);
  sim.heapExtra += sim.growth; sim.cacheExtra += sim.cacheRate;
  const n = () => 1 + rnd(-0.08, 0.08);
  const heap = 62 + sim.heapExtra + Math.sin(Date.now() / 4000) * 3;
  const lag = Math.max(1, sim.lag * n() + (sim.heapExtra > 200 ? sim.heapExtra * 0.4 : 0));
  const p95 = Math.max(18, sim.p95 * n() + (sim.heapExtra > 200 ? sim.heapExtra * 1.5 : 0));
  const err = Math.max(0, sim.err * n());
  if (!sim.force || sim.force !== 'hold') sim.orders += Math.round(rnd(0, 2));
  let health = 'green';
  if (err > 0.08 || lag > 600 || p95 > 2000) health = 'red';
  else if (err > 0.02 || lag > 120 || p95 > 400 || heap > 250) health = 'amber';
  if (sim.force === 'amber' && health === 'green') health = 'amber';
  S.health = health;
  emit('metrics', { slot: S.activeSlot, rssMB: Math.round(sim.rss + heap * 0.6), heapMB: +heap.toFixed(1), lagMs: +lag.toFixed(1), p50: Math.round(sim.p50 + (p95 - 70) * 0.15), p95: Math.round(p95), rps: +(sim.rps * n()).toFixed(1), errRate: +err.toFixed(4), cacheSize: Math.round(sim.cache + sim.cacheExtra), ordersTotal: sim.orders, inflight: Math.round(rnd(1, 4) + (lag > 500 ? 18 : 0)), health, blocked: S.blocked });
}
setInterval(tickMetrics, 1000);

const CUST = ['/', '/api/products', '/api/products?q=red+shoes', '/api/products/p-102', '/api/products?q=usb-c+cable', '/api/products?category=audio', '/api/receipt?file=receipt-1008.txt', '/api/products/p-204', '/static/app.js'];
const rndIp = base => base + Math.floor(rnd(2, 250));
function traffic(kind, method, p, status, ms, client, blocked) { emit('traffic', { kind, method, path: p, status, ms: Math.round(ms), client, ...(blocked ? { blocked: true } : {}) }); }
let attackerFlow = null; // {id, rate, mkpath}
setInterval(() => {
  const bad = sim.lag > 400;
  const n = Math.random() < sim.rps / 40 ? 1 + (Math.random() < 0.4) : 0;
  for (let i = 0; i < n; i++) {
    const checkout = Math.random() < 0.08;
    const schemaBroken = checkout && sim.force === 'amber' && attackerFlow && attackerFlow.id === 'schemadrift';
    traffic('customer', checkout ? 'POST' : 'GET', checkout ? '/api/checkout' : pick(CUST), bad && Math.random() < 0.3 ? 504 : 200, bad ? rnd(600, 3200) : rnd(8, 90), rndIp('198.51.100.'));
    void schemaBroken;
  }
  if (attackerFlow) {
    const f = attackerFlow, k = f.rate * 0.12;
    const cnt = Math.floor(k) + (Math.random() < k % 1 ? 1 : 0);
    for (let i = 0; i < cnt; i++) {
      const ip = f.ips[i % f.ips.length], blocked = S.blocked.includes(ip);
      traffic('attacker', 'GET', f.mk(), blocked ? 403 : f.status, blocked ? rnd(1, 4) : f.ms(), ip, blocked);
    }
  }
}, 120);

/* ---------------- incident flow ---------------- */
function mkReport(id, sc, att, timings, commit, models) {
  const ms = v => (v / 1000).toFixed(1) + ' s';
  return `# Postmortem — ${sc.title}\n\n**Incident** \`${id}\` · **Category** ${sc.category} · **Severity** ${sc.severity} · **Status** resolved automatically\n\n## Impact\n\n| Metric | Value |\n|---|---|\n| Time to detect | ${ms(timings.detectMs)} |\n| Time to resolve | **${ms(timings.totalMs)}** |\n| Failed requests | ${att.impact.failedRequests} |\n| Attacker requests blocked | ${att.impact.blockedRequests} |\n| Orders affected | ${att.impact.ordersAffected} |\n\n## Timeline\n\n- \`T+0.0s\` detected from telemetry only\n- \`T+${(timings.containMs / 1000).toFixed(1)}s\` contained (${sc.contain.map(c => c.action).join(', ')})\n- \`T+${((timings.containMs + timings.diagnoseMs) / 1000).toFixed(1)}s\` root cause identified\n- \`T+${((timings.totalMs - timings.detectMs - timings.deployMs) / 1000).toFixed(1)}s\` patch verified in shadow slot\n- \`T+${((timings.totalMs - timings.detectMs) / 1000).toFixed(1)}s\` promoted blue/green, zero downtime\n\n## Root cause\n\n> ${sc.rootCause}\n\n## Fix\n\n\`\`\`diff\n${sc.patch2.diff}\n\`\`\`\n\n## Verification\n\n- Unit tests: **pass**\n- Regression test \`${sc.test.file}\`: **pass**\n- Exploit replay: ${sc.gate2.exploit}\n- Traffic differential: ${sc.gate2.traffic}\n\n## Models\n\n${models.map(m => `- \`${m}\``).join('\n')}\n\nCommit: \`${commit.sha}\` ${commit.message}\n`;
}

async function playIncident(id) {
  const my = runId, sc = SC[id], cancelled = () => my !== runId;
  const A = ATTACKS.find(a => a.id === id);
  S.activeAttacks[id] = true;
  emit('attack.start', { id, name: A.name });
  const startedAt = Date.now();
  // phase 0: degradation ramps up
  const ips = id === 'cachebomb' ? ['203.0.113.88', '203.0.113.89'] : sc.attacker ? [sc.attacker] : [];
  const flow = { id, ips, rate: 0, status: 200, ms: () => 30, mk: () => '/' };
  if (id === 'redos') { Object.assign(flow, { rate: 8, status: 504, ms: () => rnd(1500, 3800), mk: () => '/api/products?q=' + 'a'.repeat(28) + '!' }); sim.tgt = { lag: 1750, p95: 3300, err: 0.11, rps: 6 }; }
  if (id === 'cachebomb') { Object.assign(flow, { rate: 60, ms: () => rnd(20, 400), mk: () => '/api/products?q=shoes&utm_session=' + Math.random().toString(16).slice(2, 10) + '-' + Math.random().toString(16).slice(2, 6) }); sim.growth = 38; sim.cacheRate = 420; sim.tgt = { lag: 40, p95: 160, err: 0.004, rps: 22 }; }
  if (id === 'schemadrift') { sim.force = 'amber'; sim.tgt = { lag: 6, p95: 70, err: 0.045, rps: 16 }; }
  if (id === 'traversal') { Object.assign(flow, { rate: 4, status: 200, ms: () => rnd(3, 12), mk: () => pick(['/api/receipt?file=../../.env', '/api/receipt?file=..%2f..%2f.env', '/api/receipt?file=/etc/passwd', '/api/receipt?file=....//....//.env']) }); sim.force = 'amber'; sim.tgt = { lag: 8, p95: 90, err: 0.012, rps: 20 }; }
  attackerFlow = ips.length ? flow : { id, ips: [], rate: 0, mk: () => '/', ms: () => 1 };
  if (!ips.length) attackerFlow.id = id;

  await sleep(id === 'schemadrift' ? 2600 : 3100); if (cancelled()) return;
  const incidentId = 'inc-' + String(++incSeq).padStart(3, '0');
  const openAt = Date.now(), ttdMs = openAt - startedAt;
  const open = { incidentId, category: sc.category, title: sc.title, severity: sc.severity, detectedAt: openAt, ttdMs, signals: sc.signals };
  S.incident = open; emit('incident.open', open);
  const tM = () => Date.now() - openAt;
  const stage = (st, status, detail, extra = {}) => emit('incident.stage', { incidentId, stage: st, status, detail, tMs: tM(), ...extra });
  const marks = { detect: ttdMs };
  stage('detect', 'done', `Detected by telemetry in ${(ttdMs / 1000).toFixed(1)} s`);
  await sleep(250); if (cancelled()) return;

  // contain
  stage('contain', 'running', 'Applying containment');
  const t1 = tM(); let blockedCount = 0;
  for (const c of sc.contain) {
    await sleep(520); if (cancelled()) return;
    emit('contain', { incidentId, ...c });
    if (c.action === 'block_ip') { S.blocked = [...new Set([...S.blocked, c.target])]; if (id === 'cachebomb') S.blocked.push('203.0.113.89'); blockedCount += 1; }
    if (c.action === 'shed_route') { sim.growth = 0; sim.cacheRate = 0; sim.tgt = { lag: 22, p95: 130, err: 0.01, rps: 16 }; }
    if (c.action === 'block_ip' && id === 'redos') sim.tgt = { lag: 70, p95: 420, err: 0.015, rps: 15 };
    if (c.action === 'rotate_secret') sim.tgt = { lag: 8, p95: 70, err: 0.002, rps: 17 };
    if (c.action === 'quarantine_orders') sim.tgt = { lag: 6, p95: 72, err: 0.02, rps: 16 };
  }
  if (id === 'cachebomb') { sim.growth = 0; sim.cacheRate = 0; }
  await sleep(300); if (cancelled()) return;
  marks.contain = tM() - t1;
  stage('contain', 'done', `${sc.contain.length} action${sc.contain.length > 1 ? 's' : ''} applied`);

  const models = [];
  let attempt = 0, passed = false, tokensTotal = 0, modelFinal = '', diagMs = 0, patchMs = 0, verifyMs = 0;
  const attemptsPlan = id === 'redos' ? [1, 2] : [2];
  for (const plan of attemptsPlan) {
    attempt++;
    const weak = plan === 1;
    const model = weak ? sc.model1 : (sc.model2 || sc.model1);
    if (attempt === 1) stage('diagnose', 'running', 'Reading logs, source and evidence', { attempt });
    else { stage('diagnose', 'running', 'Retrying with gate feedback · escalating model', { attempt }); }
    const td0 = tM();
    emit('llm.start', { incidentId, attempt, model: 'auto', mode: S.mode });
    const full = (weak ? sc.analysis1 : (sc.analysis2 || sc.analysis1)) + '\n```json\n' + JSON.stringify({ root_cause: sc.rootCause, summary: weak ? 'Cap query length at 64 chars' : sc.summary, edits: [{ file: (weak ? sc.patch1 : sc.patch2).file, find: '…', replace: '…' }], regression_test: { file: sc.test.file, content: '…' } }, null, 2) + '\n```\n';
    const llmT0 = Date.now(); let i = 0;
    await sleep(700);
    while (i < full.length) {
      if (cancelled()) return;
      const n = Math.floor(rnd(8, 22)); emit('llm.delta', { incidentId, text: full.slice(i, i + n) }); i += n; await sleep(38);
    }
    const ms = Date.now() - llmT0, tokensOut = Math.round(full.length / 3.6), tokensIn = 9400 + Math.round(rnd(0, 900));
    tokensTotal += tokensOut; modelFinal = model; models.push(model);
    emit('llm.done', { incidentId, attempt, modelServed: model, tokensIn, tokensOut, ms, tps: +(tokensOut / (ms / 1000)).toFixed(1) });
    emit('diagnosis', { incidentId, rootCause: sc.rootCause, summary: weak ? 'Cap query length at 64 characters' : sc.summary });
    diagMs += tM() - td0; stage('diagnose', 'done', sc.rootCause, { attempt });
    await sleep(200);
    const tp0 = tM(); stage('patch', 'running', 'Writing patch + regression test', { attempt }); await sleep(900); if (cancelled()) return;
    const P = weak ? sc.patch1 : sc.patch2;
    emit('patch', { incidentId, attempt, files: [{ file: P.file, diff: P.diff }], regressionTest: sc.test });
    patchMs += tM() - tp0; stage('patch', 'done', `${P.diff.split('\n').filter(l => /^[+-]/.test(l)).length} lines changed in ${P.file}`, { attempt });
    await sleep(250);
    // verify gate
    const tv0 = tM(); stage('verify', 'running', 'Shadow-slot verification gate', { attempt });
    const gc = async (check, status, detail, ms) => { emit('gate.check', { incidentId, attempt, check, status, detail, ms }); };
    for (const [chk, run, ok, d, t] of [
      ['unit_tests', 'Running 31 tests…', 'pass', '31/31 passed', 1480],
      ['regression_test', 'Running ' + sc.test.file, 'pass', weak ? 'passes (fails on old code too — warn)' : 'passes on candidate, fails on old code', 420],
    ]) {
      await gc(chk, 'running', run); await sleep(t * 0.8); if (cancelled()) return;
      await gc(chk, weak && chk === 'regression_test' ? 'warn' : ok, d, t);
    }
    await gc('exploit_replay', 'running', 'Replaying captured attack at candidate'); await sleep(weak ? 2200 : 1300); if (cancelled()) return;
    if (weak) {
      await gc('exploit_replay', 'fail', sc.reject, 2210);
      emit('gate.result', { incidentId, attempt, passed: false, reason: sc.reject });
      verifyMs += tM() - tv0; stage('verify', 'failed', 'Patch rejected — exploit still works', { attempt });
      await sleep(1600); continue;
    }
    await gc('exploit_replay', 'pass', sc.gate2.exploit, 1310);
    await gc('traffic_diff', 'running', 'Replaying 60 sampled benign requests'); await sleep(1100); if (cancelled()) return;
    await gc('traffic_diff', 'pass', sc.gate2.traffic, 1130);
    await gc('health_probe', 'running', 'Probing candidate'); await sleep(450);
    await gc('health_probe', 'pass', '200 OK · lag 3 ms', 460);
    emit('gate.result', { incidentId, attempt, passed: true, reason: 'All checks passed' });
    verifyMs += tM() - tv0; stage('verify', 'done', 'All gate checks passed', { attempt });
    passed = true;
  }
  if (!passed || cancelled()) return;

  // promote
  const tpr = tM(); stage('promote', 'running', 'Blue/green flip');
  await sleep(900); if (cancelled()) return;
  const from = S.activeSlot, to = from === 'blue' ? 'green' : 'blue';
  const sha = Math.random().toString(16).slice(2, 9);
  const commit = { sha, message: `${sc.commit} [lazarus incident ${incidentId}]` };
  S.activeSlot = to; S.commits = [{ ...commit, t: Date.now() }, ...S.commits];
  sim.growth = 0; sim.cacheRate = 0; sim.heapExtra = 0; sim.cacheExtra = 0; sim.force = null;
  sim.tgt = { lag: 6, p95: 70, err: 0.002, rps: 16 };
  emit('deploy', { incidentId, from, to, commit });
  const deployMs = tM() - tpr; stage('promote', 'done', `${from} → ${to} · zero dropped requests`);
  await sleep(300);
  stage('watch', 'running', 'Watching 6 s for regressions');
  await sleep(6000); if (cancelled()) return;
  stage('watch', 'done', 'Healthy: error rate 0.2%, p95 71 ms');
  const totalMs = ttdMs + tM();
  const timings = { detectMs: ttdMs, containMs: marks.contain, diagnoseMs: diagMs, patchMs, verifyMs, deployMs, totalMs };
  const impact = { failedRequests: id === 'redos' ? 187 : id === 'cachebomb' ? 42 : 0, blockedRequests: id === 'schemadrift' ? 0 : id === 'cachebomb' ? 3980 : 412, ordersAffected: id === 'schemadrift' ? 14 : 0, secretsRotated: id === 'traversal' ? 1 : 0 };
  const reportId = 'rep-' + incidentId;
  const md = mkReport(incidentId, sc, { impact }, timings, commit, [...new Set(models)]);
  reports[reportId] = md;
  stage('resolved', 'done', 'Incident resolved');
  const res = { incidentId, timings, model: modelFinal, attempts: attempt, commit, reportId, impact };
  emit('incident.resolved', res);
  emit('report', { reportId, incidentId, markdown: md });
  const st = S.stats; st.avgMttrMs = Math.round((st.avgMttrMs * st.incidentsResolved + totalMs) / (st.incidentsResolved + 1)); st.incidentsResolved++;
  S.incidents = [{ incidentId, title: sc.title, category: sc.category, severity: sc.severity, totalMs, model: modelFinal, attempts: attempt, commit, reportId, status: 'resolved', t: Date.now() }, ...S.incidents];
  S.incident = null; attackerFlow = null; S.blocked = [];
  S.activeAttacks[id] = false; emit('attack.stop', { id, name: A.name });
}

/* ---------------- http ---------------- */
function json(res, code, obj) { res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(obj)); }
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }); return res.end(); }
  if (p === '/api/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'access-control-allow-origin': '*' });
    res.write(`data: ${JSON.stringify({ id: ++seq, t: Date.now(), type: 'snapshot', ...snapshot() })}\n\n`);
    for (const ev of [...ring, ...mring, ...tring].sort((a, b) => a.id - b.id)) res.write(`data: ${JSON.stringify(ev)}\n\n`);
    clients.add(res); req.on('close', () => clients.delete(res));
    const ka = setInterval(() => res.write(': ka\n\n'), 15000); req.on('close', () => clearInterval(ka));
    return;
  }
  if (p === '/api/state') return json(res, 200, snapshot());
  if (p === '/api/config') return json(res, 200, { mode: S.mode, model: 'auto', baseUrl: 'https://api.fireworks.ai/inference/v1', hasKey: false, shopUrl: 'http://localhost:7001/' });
  if (p === '/api/commits') return json(res, 200, S.commits);
  let m;
  if ((m = p.match(/^\/api\/report\/(.+)$/))) { const r = reports[m[1]]; if (!r) return json(res, 404, { error: 'not found' }); res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'access-control-allow-origin': '*' }); return res.end(r); }
  if (req.method === 'POST' && (m = p.match(/^\/api\/attack\/([a-z]+)\/stop$/))) { runId++; attackerFlow = null; sim.tgt = { lag: 6, p95: 70, err: 0.002, rps: 16 }; sim.growth = 0; sim.cacheRate = 0; sim.force = null; S.activeAttacks[m[1]] = false; emit('attack.stop', { id: m[1], name: m[1] }); return json(res, 200, { ok: true }); }
  if (req.method === 'POST' && (m = p.match(/^\/api\/attack\/([a-z]+)$/))) {
    if (!SC[m[1]]) return json(res, 404, { error: 'unknown attack' });
    if (S.incident) return json(res, 409, { error: 'incident in progress' });
    playIncident(m[1]).catch(e => console.error(e)); return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && p === '/api/reset') { runId++; attackerFlow = null; Object.assign(sim, { tgt: { lag: 6, p95: 70, err: 0.002, rps: 16 }, growth: 0, cacheRate: 0, heapExtra: 0, cacheExtra: 0, force: null }); const mode = S.mode; S = freshState(); S.mode = mode; ring.length = 0; emit('reset', {}); return json(res, 200, { ok: true }); }
  if (req.method === 'POST' && p === '/api/mode') { let b = ''; req.on('data', d => b += d); req.on('end', () => { try { S.mode = JSON.parse(b).mode === 'live' ? 'live' : 'recorded'; } catch {} emit('mode', { mode: S.mode, model: S.model }); json(res, 200, { mode: S.mode }); }); return; }
  // static
  let f = path.normalize(path.join(ROOT, p === '/' ? 'index.html' : p));
  if (!f.startsWith(ROOT) || f.endsWith('mock-server.js')) { res.writeHead(403); return res.end(); }
  fs.readFile(f, (e, buf) => { if (e) { res.writeHead(404); return res.end('not found'); } res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-store' }); res.end(buf); });
});
server.listen(PORT, () => console.log(`[mock] LAZARUS UI on http://localhost:${PORT}  (speed x${SPEED})`));

if (process.argv.includes('--shop')) {
  http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><meta charset=utf-8><body style="margin:0;font:14px system-ui;background:#fff8f0;color:#1d1a16"><header style="padding:14px 22px;display:flex;justify-content:space-between;background:#fff;border-bottom:1px solid #eadfd2"><b style="font-size:18px">Northwind</b><span>Cart (0)</span></header><div style="padding:22px"><h2 style="margin:0 0 14px">Spring collection</h2><div style="display:grid;grid-template-columns:repeat(3,1fr);gap:14px">${['👟 Trail shoes $89', '🎧 Headphones $129', '🎒 Day pack $64', '⌚ Watch $199', '🧢 Cap $24', '🔌 USB-C cable $12'].map(x => `<div style="background:#fff;border:1px solid #eadfd2;border-radius:12px;padding:18px;text-align:center"><div style="font-size:40px">${x.split(' ')[0]}</div><div style="margin-top:6px">${x.slice(3)}</div></div>`).join('')}</div></div>`);
  }).listen(7001, () => console.log('[mock] fake shop on :7001'));
}

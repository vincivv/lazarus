'use strict';
// The healer pipeline: detect -> contain -> diagnose -> patch -> verify -> promote -> watch -> resolved.
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const bus = require('./bus');
const proxy = require('./proxy');
const paygate = require('./paygate');
const sup = require('./supervisor');
const detector = require('./detector');
const evidence = require('./evidence');
const prompts = require('./prompts');
const llm = require('./llm');
const patcher = require('./patcher');
const gate = require('./gate');
const report = require('./report');
const { sleep, httpReq } = require('./util');

const S = {
  mode: cfg.MODE, seq: 2040, current: null, incidents: [], quarantine: new Set(),
  testRollbackNext: false, abort: null,
};

class Cancelled extends Error { constructor() { super('cancelled'); this.cancelled = true; } }
const pace = (ms) => sleep(Math.round(ms * cfg.PACE));

// ---------- public views ----------
const modelName = () => cfg.LLM_MODEL;
function summary(inc) {
  return { incidentId: inc.id, category: inc.category, title: inc.title, severity: inc.severity, status: inc.status, detectedAt: inc.detectedAt, ttdMs: inc.ttdMs, totalMs: inc.timings ? inc.timings.totalMs : null, model: inc.model || null, attempts: inc.attempts.length, commit: inc.commit || null, reportId: inc.reportId || null };
}
function currentView() {
  const inc = S.current;
  if (!inc) return null;
  return { ...summary(inc), signals: inc.signals, stage: inc.stage, stages: inc.stages, attempt: inc.attempts.length || 1, containment: inc.containment, mode: inc.mode };
}
function stats() {
  const done = S.incidents.filter((i) => i.status === 'resolved' && i.timings);
  return { incidentsResolved: done.length, avgMttrMs: done.length ? Math.round(done.reduce((a, i) => a + i.timings.totalMs, 0) / done.length) : 0 };
}
function snapshot() {
  return {
    mode: S.mode, model: modelName(), activeSlot: sup.activeSlot(), health: detector.health(), attacks: require('./attacks').meta(),
    incident: currentView(), incidents: S.incidents.map(summary).reverse(), commits: sup.commits(20), blocked: proxy.blocked(), stats: stats(),
  };
}

// ---------- event helpers ----------
function note(inc, label, text) { inc.timeline.push({ tMs: Date.now() - inc.openedAt, label, text }); }
function stage(inc, name, status, detail, extra = {}) {
  const tMs = Date.now() - inc.openedAt;
  inc.stage = name;
  inc.stages[name] = { status, detail, tMs };
  bus.emit('incident.stage', { incidentId: inc.id, stage: name, status, detail, tMs, ...extra });
  note(inc, name, `${status}${detail ? ' — ' + detail : ''}`);
}
const chk = (inc) => { if (inc.cancelled) throw new Cancelled(); };

// ---------- containment ----------
function emitContain(inc, action, target, detail) {
  inc.containment.push({ action, target, detail });
  bus.emit('contain', { incidentId: inc.id, action, target, detail });
  note(inc, 'contain', `${action} ${target} — ${detail}`);
}

async function contain(inc, ev) {
  stage(inc, 'contain', 'running', 'Applying containment before diagnosis');
  const t0 = Date.now();
  const cat = inc.category;
  const last = detector.last() || {};
  if (cat === 'latency' || cat === 'memory') {
    let targets = ev.culprits.slice(0, 6);
    if (!targets.length) {
      // no clear culprit: rate-limit the busiest clients instead of guessing
      for (const c of proxy.topClients(5).slice(0, 3)) { proxy.rateLimit(c.ip, 20); emitContain(inc, 'rate_limit', c.ip, `Throttled to 20 req/s (${Math.round(c.rps)} req/s observed)`); await pace(150); }
      if (cat === 'latency') { proxy.shedRoute('search', { method: 'GET', prefix: '/api/products', param: 'q', message: 'Search is temporarily degraded.' }); emitContain(inc, 'shed_route', 'GET /api/products?q=*', 'Search shed to protect checkout'); }
    }
    for (const ip of targets) {
      proxy.block(ip, cat);
      const why = cat === 'latency' ? 'repeatedly triggered multi-second handler stalls' : `${Math.round((proxy.topClients(5).find((c) => c.ip === ip) || {}).rps || 0)} req/s of unique URLs`;
      emitContain(inc, 'block_ip', ip, `Blocked at the edge: ${why}`);
      await pace(180);
    }
    // recycle the (possibly wedged / bloated) worker so queued work and memory are dropped
    const wedged = !last.ok || last.lagMs > 250;
    if (cat === 'memory' || wedged) {
      const drained = cat === 'memory' ? `reclaimed ~${Math.round(last.heapMB || 0)} MB heap` : 'dropped queued hostile requests';
      emitContain(inc, 'shed_route', cat === 'memory' ? 'GET /api/products (cache)' : 'GET /api/products?q=*', `Recycled ${sup.activeSlot()} worker (${drained})`);
      await sup.restartSlot(sup.activeSlot(), { hard: true });
      chk(inc);
    }
  } else if (cat === 'data') {
    proxy.shedRoute('checkout', { method: 'POST', prefix: '/api/checkout', message: 'Checkout is briefly paused while we reconcile payments. Please retry in a minute.' });
    emitContain(inc, 'shed_route', 'POST /api/checkout', 'Checkout paused (HTTP 503) to stop recording bad orders');
    await pace(200);
    const bad = new Set();
    for (const e of detector.badOrders()) if (e.orderId) bad.add(e.orderId);
    for (const l of evidence.recentLogs('order', 120000)) if (!Number.isFinite(l.totalCents) || l.totalCents !== l.cartCents) bad.add(l.orderId);
    for (const id of bad) S.quarantine.add(id);
    inc.quarantined = new Set(bad);
    emitContain(inc, 'quarantine_orders', `${bad.size} orders`, `Orders ${[...bad].slice(0, 4).join(', ')}${bad.size > 4 ? ', …' : ''} flagged for reconciliation / re-charge review`);
  } else if (cat === 'security') {
    for (const ip of ev.culprits.slice(0, 6)) { proxy.block(ip, 'security'); emitContain(inc, 'block_ip', ip, 'Blocked at the edge: directory-traversal probes against /api/receipt'); await pace(180); }
    if (ev.leaked || detector.receiptEvents().some((e) => e.obj.status === 200)) {
      const r = sup.rotateSecret();
      emitContain(inc, 'rotate_secret', 'NW_SESSION_SECRET', `Secret rotated (${r.hint}), sessions invalidated; worker restarted to load it`);
      inc.secretsRotated = 1;
      await sup.restartSlot(sup.activeSlot(), { hard: false });
      chk(inc);
    }
  }
  if (!inc.containment.length) emitContain(inc, 'rate_limit', 'edge', 'No clear offender identified; protective rate limits enabled');
  detector.setFloor('amber');
  inc.timings.containMs = Date.now() - t0;
  stage(inc, 'contain', 'done', `${inc.containment.length} action(s) in ${inc.timings.containMs} ms`);
}

// data incident: orders that slip through before the shed takes effect are still quarantined
sup.events.on('log', ({ slot, obj }) => {
  const inc = S.current;
  if (!inc || inc.status !== 'open' || inc.category !== 'data' || !obj || obj.evt !== 'order' || slot !== sup.activeSlot()) return;
  if (!Number.isFinite(obj.totalCents) || obj.totalCents !== obj.cartCents) { S.quarantine.add(obj.orderId); if (inc.quarantined) inc.quarantined.add(obj.orderId); }
});

// ---------- LLM round ----------
async function llmRound(inc, attempt, messages, signal) {
  const wantLive = S.mode === 'live' && !!cfg.FIREWORKS_API_KEY;
  const model = attempt >= 2 ? cfg.LLM_MODEL_ESCALATE : cfg.LLM_MODEL;
  let buf = '';
  let timer = null;
  const flush = () => { clearTimeout(timer); timer = null; if (buf) { bus.emit('llm.delta', { incidentId: inc.id, text: buf }); buf = ''; } };
  const onDelta = (text) => { buf += text; if (!timer) timer = setTimeout(flush, 40); };
  let result, mode = wantLive ? 'live' : 'recorded';
  if (wantLive) {
    bus.emit('llm.start', { incidentId: inc.id, attempt, model, mode: 'live' });
    try { result = await llm.streamCompletion({ model, messages, onDelta, signal }); }
    catch (err) {
      flush();
      if (err.aborted) throw new Cancelled();
      note(inc, 'llm', `live model unavailable (${String(err.message).slice(0, 120)}); falling back to recorded brain`);
      bus.emit('llm.delta', { incidentId: inc.id, text: `\n[live model unavailable: ${String(err.message).slice(0, 100)} — switching to recorded replay]\n\n` });
      mode = 'recorded';
    }
  }
  if (!result) {
    if (!wantLive) bus.emit('llm.start', { incidentId: inc.id, attempt, model: 'recorded', mode: 'recorded' });
    else bus.emit('llm.start', { incidentId: inc.id, attempt, model: 'recorded', mode: 'recorded' });
    result = await llm.replayRecorded(inc.category, attempt - 1, onDelta, signal, messages);
  }
  flush();
  const rec = { attempt, mode, model, modelServed: result.modelServed, tokensIn: result.tokensIn, tokensOut: result.tokensOut, ms: result.ms, tps: result.tps };
  inc.llm.push(rec);
  inc.model = result.modelServed;
  bus.emit('llm.done', { incidentId: inc.id, attempt, modelServed: result.modelServed, tokensIn: result.tokensIn, tokensOut: result.tokensOut, ms: result.ms, tps: result.tps });
  return result;
}

const plus = (files) => files.reduce((a, f) => { for (const l of f.diff.split('\n')) { if (l.startsWith('+') && !l.startsWith('+++')) a.add++; else if (l.startsWith('-') && !l.startsWith('---')) a.del++; } return a; }, { add: 0, del: 0 });

// ---------- watch ----------
async function watch(inc, deployed, ev) {
  stage(inc, 'watch', 'running', `Watching ${deployed.to} for ${(cfg.WATCH_MS / 1000).toFixed(0)} s: health, latency, error rate, exploit re-run`);
  let injected = false;
  if (S.testRollbackNext) {   // presenter/test hook: simulate a bad deploy that only shows up in production
    S.testRollbackNext = false; injected = true;
    const p = sup.slots[deployed.to].proc;
    if (p) { try { p.kill('SIGSTOP'); } catch (_) { /* ignore */ } }
  }
  const end = Date.now() + cfg.WATCH_MS;
  let badStreak = 0, probes = 0, exploitRun = false;
  const port = sup.slots[deployed.to].port;
  while (Date.now() < end) {
    chk(inc);
    await sleep(500);
    const h = await httpReq({ port, path: '/healthz', timeout: 700 });
    const m = await httpReq({ port, path: '/_metrics', timeout: 700 });
    probes++;
    let lag = 0, p95 = 0;
    try { const j = JSON.parse(m.body); lag = j.eventLoopLagMs; p95 = j.p95; } catch (_) { /* counted below */ }
    const w = proxy.window(3);
    const bad = h.status !== 200 || m.status !== 200 || lag > 250 || p95 > 900 || (w.n >= 10 && w.errRate > 0.08);
    badStreak = bad ? badStreak + 1 : 0;
    if (badStreak >= 2) {
      return { ok: false, reason: (h.status !== 200 ? 'health probe failing after deploy' : lag > 250 ? `event-loop lag ${lag} ms after deploy` : `error rate ${(w.errRate * 100).toFixed(1)}% / p95 ${p95} ms after deploy`) + (injected ? ' (injected demo fault)' : '') };
    }
    if (!exploitRun && Date.now() > end - cfg.WATCH_MS / 2) {
      exploitRun = true;
      const ex = await gate.quickExploit(inc.category, port, ev);
      if (!ex.pass) return { ok: false, reason: 'exploit succeeds against the promoted slot: ' + ex.detail };
    }
  }
  return { ok: true, detail: `${probes} probes healthy, exploit re-run clean, error rate ${(proxy.window(5).errRate * 100).toFixed(1)}%` };
}

// ---------- the pipeline ----------
async function run(inc, trig) {
  const acc = { diagnose: 0, patch: 0, verify: 0 };
  inc.timings = { detectMs: inc.ttdMs, containMs: 0 };
  stage(inc, 'detect', 'done', trig.signals.map((s) => `${s.label} ${s.value}${s.unit || ''}`).slice(0, 2).join(' · '));
  await pace(120);
  chk(inc);
  const ev = evidence.collect(inc.category);       // snapshot BEFORE containment alters the picture
  await contain(inc, ev);
  chk(inc);

  const feedback = [];
  let lastRootCause = '';
  for (let attempt = 1; attempt <= cfg.MAX_ATTEMPTS; attempt++) {
    chk(inc);
    const tDiag = Date.now();
    const files = sup.readSources();
    inc.sourceCount = files.length;
    stage(inc, 'diagnose', 'running', attempt === 1 ? `Reading ${inc.sourceCount} source files + telemetry` : `Attempt ${attempt}: re-analysing after rejection`, { attempt });
    const messages = prompts.build({ incidentId: inc.id, category: inc.category, symptoms: ev.symptoms, containment: inc.containment.map((c) => `${c.action} ${c.target}: ${c.detail}`), sections: ev.sections, files, feedback });
    const ctl = new AbortController(); S.abort = ctl;
    let result;
    try { result = await llmRound(inc, attempt, messages, ctl.signal); }
    catch (err) {
      if (err.cancelled || err.aborted) throw new Cancelled();
      feedback.push({ reason: 'LLM call failed: ' + err.message });
      stage(inc, 'diagnose', 'failed', 'LLM call failed: ' + String(err.message).slice(0, 140), { attempt });
      inc.attempts.push({ n: attempt, passed: false, reason: 'LLM call failed: ' + err.message });
      continue;
    }
    chk(inc);
    acc.diagnose += Date.now() - tDiag;
    const parsed = llm.parseResponse(result.text);
    const v = parsed.obj ? patcher.validate(parsed.obj) : { ok: false, error: parsed.error };
    const rootCause = parsed.obj && parsed.obj.root_cause ? String(parsed.obj.root_cause) : (parsed.analysis.split(/(?<=[.!?])\s/)[0] || '').slice(0, 300);
    const summaryLine = parsed.obj && parsed.obj.summary ? String(parsed.obj.summary).slice(0, 140) : 'automated fix';
    if (!v.ok) {
      feedback.push({ rootCause, reason: `Your response was unusable: ${v.error}. Follow the output format exactly.`, summary: summaryLine });
      inc.attempts.push({ n: attempt, passed: false, reason: v.error, summary: summaryLine });
      stage(inc, 'diagnose', 'failed', 'Unusable model output: ' + String(v.error).slice(0, 120), { attempt });
      continue;
    }
    lastRootCause = rootCause;
    inc.rootCause = rootCause;
    stage(inc, 'diagnose', 'done', rootCause.slice(0, 160), { attempt });
    bus.emit('diagnosis', { incidentId: inc.id, rootCause, summary: summaryLine });

    // ----- patch -----
    const tPatch = Date.now();
    stage(inc, 'patch', 'running', `Applying ${v.edits.length} edit(s) to a candidate copy`, { attempt });
    const candDir = path.join(cfg.CANDIDATES, `${inc.id}-a${attempt}`);
    const baseDir = candDir + '-base';
    sup.copyTree(cfg.REPO, candDir);
    sup.copyTree(cfg.REPO, baseDir);
    fs.mkdirSync(path.join(baseDir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(baseDir, v.test.file), v.test.content);
    const ap = patcher.apply(candDir, v.edits, v.test);
    await pace(250);
    chk(inc);
    if (!ap.ok) {
      acc.patch += Date.now() - tPatch;
      feedback.push({ rootCause, reason: `The patch could not be applied: ${ap.error}`, summary: summaryLine });
      inc.attempts.push({ n: attempt, passed: false, reason: ap.error, summary: summaryLine });
      stage(inc, 'patch', 'failed', ap.error.slice(0, 160), { attempt });
      cleanDirs(candDir, baseDir);
      continue;
    }
    const { add, del } = plus(ap.files);
    stage(inc, 'patch', 'done', `${ap.files.map((f) => f.file).join(', ')} (+${add} −${del}) + ${v.test.file}`, { attempt });
    bus.emit('patch', { incidentId: inc.id, attempt, files: ap.files.map((f) => ({ file: f.file, diff: f.diff })), regressionTest: { file: v.test.file, content: v.test.content } });
    acc.patch += Date.now() - tPatch;
    const att = { n: attempt, passed: false, summary: summaryLine, rootCause, files: ap.files.map((f) => ({ file: f.file, diff: f.diff, after: f.after })), test: v.test, gate: null };
    inc.attempts.push(att);

    // ----- verify -----
    const tVer = Date.now();
    stage(inc, 'verify', 'running', 'Shadow-testing the patch before it touches production', { attempt });
    const g = await gate.run({
      candDir, baseDir, test: v.test, category: inc.category, ev,
      isCancelled: () => !!inc.cancelled,
      emit: (check, status, detail, ms) => { bus.emit('gate.check', { incidentId: inc.id, attempt, check, status, detail, ...(ms != null ? { ms } : {}) }); note(inc, 'gate', `${check} ${status} — ${detail}`); },
    });
    chk(inc);
    acc.verify += Date.now() - tVer;
    att.gate = g;
    bus.emit('gate.result', { incidentId: inc.id, attempt, passed: g.passed, reason: g.reason });
    if (!g.passed) {
      att.reason = g.reason;
      stage(inc, 'verify', 'failed', g.reason.slice(0, 200), { attempt });
      feedback.push({ rootCause, reason: `Gate check "${g.failedCheck}" failed: ${g.reason}`, summary: summaryLine, diff: ap.files.map((f) => f.diff).join('\n') });
      cleanDirs(candDir, baseDir);
      await pace(600);
      continue;
    }
    stage(inc, 'verify', 'done', `All ${g.checks.length} gate checks passed`, { attempt });
    att.passed = true;
    cleanDirs(baseDir);

    // ----- promote -----
    const tProm = Date.now();
    stage(inc, 'promote', 'running', 'Committing fix, booting inactive slot, flipping traffic', { attempt });
    let commit, deployed;
    try {
      for (const f of ap.files) fs.writeFileSync(path.join(cfg.REPO, f.file), f.after);
      fs.mkdirSync(path.dirname(path.join(cfg.REPO, v.test.file)), { recursive: true });
      fs.writeFileSync(path.join(cfg.REPO, v.test.file), v.test.content);
      commit = sup.commit(`fix(${inc.category}): ${summaryLine} [lazarus incident ${inc.id}]`);
      deployed = await sup.deployFromRepo();
    } catch (err) {
      try { sup.revertHead(); } catch (_) { /* nothing to revert */ }
      stage(inc, 'promote', 'failed', 'Deploy failed: ' + String(err.message).slice(0, 140), { attempt });
      feedback.push({ rootCause, reason: 'The verified patch failed to boot in the production slot: ' + err.message, summary: summaryLine });
      att.passed = false; att.reason = 'deploy failed: ' + err.message;
      cleanDirs(candDir);
      continue;
    }
    cleanDirs(candDir);
    chk(inc);
    inc.commit = commit;
    unshedForCategory(inc.category);
    inc.timings.deployMs = Date.now() - tProm;
    bus.emit('deploy', { incidentId: inc.id, from: deployed.from, to: deployed.to, commit });
    note(inc, 'deploy', `${deployed.from} -> ${deployed.to}, commit ${commit.sha}`);
    stage(inc, 'promote', 'done', `${deployed.from} → ${deployed.to} · ${commit.sha} · old slot kept warm`, { attempt });
    detector.setFloor(null);

    // ----- watch -----
    const w = await watch(inc, deployed, ev);
    chk(inc);
    if (!w.ok) {
      stage(inc, 'watch', 'failed', w.reason, { attempt });
      try {
        await sup.flipBack(deployed.from);
        const rv = sup.revertHead();
        note(inc, 'rollback', `flipped back to ${deployed.from}, reverted ${commit.sha} as ${rv.sha}`);
      } catch (err) { note(inc, 'rollback', 'rollback error: ' + err.message); }
      inc.commit = null;
      bus.emit('incident.rolled_back', { incidentId: inc.id, reason: w.reason });
      att.passed = false; att.reason = 'rolled back: ' + w.reason;
      feedback.push({ rootCause, reason: `The patch passed the gate but regressed in production and was rolled back: ${w.reason}`, summary: summaryLine, diff: ap.files.map((f) => f.diff).join('\n') });
      detector.setFloor('amber');
      continue;
    }
    stage(inc, 'watch', 'done', w.detail, { attempt });
    return finish(inc, acc, attempt);
  }
  // exhausted
  inc.status = 'failed';
  const reason = `No verified fix after ${cfg.MAX_ATTEMPTS} attempts. Containment stays in place; paging the on-call human.`;
  stage(inc, 'resolved', 'failed', reason);
  S.incidents.push(inc);
  inc.reportId = inc.id;
  inc.reportMd = report.build(inc);
  bus.emit('incident.failed', { incidentId: inc.id, reason });
  bus.emit('report', { reportId: inc.id, incidentId: inc.id, markdown: inc.reportMd });
  detector.setFloor('amber');
  S.current = null;
  detector.release();
}

function unshedForCategory(cat) { if (cat === 'data') proxy.unshed('checkout'); if (cat === 'latency') proxy.unshed('search'); }
function cleanDirs(...dirs) { for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) { /* ignore */ } } }

function finish(inc, acc, attempt) {
  const now = Date.now();
  const t = inc.timings;
  t.diagnoseMs = acc.diagnose; t.patchMs = acc.patch; t.verifyMs = acc.verify;
  t.totalMs = (now - inc.openedAt) + (inc.ttdMs || 0);       // MTTR counts from the first anomalous sample
  const tot = proxy.totals();
  inc.impact = {
    failedRequests: Math.max(0, tot.failed - inc.base.failed),
    blockedRequests: Math.max(0, (tot.blocked + tot.ratelimited) - inc.base.blocked),
    ordersAffected: inc.quarantined ? inc.quarantined.size : 0,
    secretsRotated: inc.secretsRotated || 0,
  };
  inc.status = 'resolved';
  inc.reportId = inc.id;
  stage(inc, 'resolved', 'done', `Recovered in ${(t.totalMs / 1000).toFixed(1)} s`);
  inc.reportMd = report.build(inc);
  S.incidents.push(inc);
  bus.emit('incident.resolved', { incidentId: inc.id, timings: { detectMs: t.detectMs, containMs: t.containMs, diagnoseMs: t.diagnoseMs, patchMs: t.patchMs, verifyMs: t.verifyMs, deployMs: t.deployMs, totalMs: t.totalMs }, model: inc.model, attempts: attempt, commit: inc.commit, reportId: inc.id, impact: inc.impact });
  bus.emit('report', { reportId: inc.id, incidentId: inc.id, markdown: inc.reportMd });
  S.current = null;
  detector.setFloor(null);
  detector.release();
}

// ---------- entry points ----------
function onTrigger(trig) {
  if (S.current) { detector.release(0); return; }
  const id = `INC-${++S.seq}`;
  const tot = proxy.totals();
  const inc = {
    id, category: trig.category, title: trig.title, severity: trig.severity, signals: trig.signals, status: 'open', mode: S.mode,
    openedAt: trig.detectedAt, detectedAt: trig.detectedAt, ttdMs: Math.max(0, trig.detectedAt - trig.firstSeenAt),
    stage: 'detect', stages: {}, timeline: [], containment: [], attempts: [], llm: [], model: null, cancelled: false,
    base: { failed: tot.failed, blocked: tot.blocked + tot.ratelimited }, sourceCount: 0,
  };
  S.current = inc;
  detector.setFloor('red');
  bus.emit('incident.open', { incidentId: id, category: inc.category, title: inc.title, severity: inc.severity, detectedAt: inc.detectedAt, ttdMs: inc.ttdMs, signals: inc.signals });
  note(inc, 'detect', `${inc.title} (TTD ${inc.ttdMs} ms)`);
  stage(inc, 'detect', 'running', 'Anomaly confirmed from telemetry');
  run(inc, trig).catch((err) => {
    if (err && err.cancelled) return;
    console.error('[healer] pipeline error', err);
    inc.status = 'failed';
    bus.emit('incident.failed', { incidentId: inc.id, reason: 'internal error: ' + String(err && err.message).slice(0, 200) });
    S.incidents.push(inc);
    if (S.current === inc) S.current = null;
    detector.setFloor('amber');
    detector.release();
  });
}

async function reset() {
  if (S.current) { S.current.cancelled = true; S.current.status = 'cancelled'; if (S.abort) S.abort.abort(); }
  S.current = null;
  S.incidents = [];
  S.quarantine.clear();
  S.testRollbackNext = false;
  S.seq = 2040;
}

module.exports = {
  onTrigger, reset, snapshot, stats, currentView, summary,
  getMode: () => S.mode, setMode: (m) => { S.mode = m; },
  incident: (id) => S.incidents.find((i) => i.id === id) || (S.current && S.current.id === id ? S.current : null),
  incidents: () => S.incidents, current: () => S.current,
  armRollbackTest: () => { S.testRollbackNext = true; },
  quarantined: () => [...S.quarantine],
};

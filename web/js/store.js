/* LAZARUS web store — single source of truth for the UI, fed by SSE (/api/events).
 *
 * Interpretation notes where SPEC.md is ambiguous (simplest reading chosen):
 *  - metrics.errRate is a FRACTION (0..1); the UI renders it as a percentage.
 *  - metrics.rps/p50/p95/lagMs/heapMB/cacheSize are plain numbers; health is 'green'|'amber'|'red'.
 *  - snapshot.incident is either null or an object shaped like incident.open (+ optional extra fields).
 *    The ≤300-event replay that follows the snapshot rebuilds stages/gate/trace, so the snapshot is only a seed.
 *  - snapshot.incidents[] items are read leniently: {incidentId,title,category,severity,status,totalMs|timings.totalMs,
 *    model,attempts,commit,reportId,t}. Missing fields render as "—".
 *  - incident.resolved.timings.totalMs is the headline MTTR (the mock measures it from the attack start, i.e. incl. detection).
 *  - incident.stage.tMs = ms since incident open; per-stage duration = tMs(done|failed) - tMs(running) of the same stage.
 *  - Events older than 5 s (by envelope t) are treated as "replay": they update state but never trigger flourishes/toasts.
 *  - tokens/s shown live = chars received / 4 per second while llm.delta flows; llm.done.tps replaces it when it arrives.
 *  - Phase (drives colours): attack (incident open, pre-contain, or metrics red) → healing (post-contain) → healed (6 s after resolve) → healthy;
 *    degraded = metrics amber with no incident.
 */
(function () {
  const BASE = location.protocol === 'file:' ? 'http://localhost:7000' : '';
  const listeners = {};
  const S = {
    connected: false, everConnected: false,
    mode: 'recorded', model: 'auto', activeSlot: 'blue', health: 'green',
    attacks: [], activeAttacks: {}, blocked: [], stats: { incidentsResolved: 0, avgMttrMs: 0 }, commits: [], incidents: [],
    inc: null, lastResolved: null, healedUntil: 0, phase: 'healthy',
    metrics: null, series: { p95: [], p50: [], lag: [], heap: [], cache: [], err: [], rps: [] }, markers: [], transport: 'sse',
    tc: { customer: 0, attacker: 0, blocked: 0 },
    llm: { model: null, modelServed: null, tps: null, tokensOut: null, tokensIn: null, ms: null, mode: null, attempt: 0, streaming: false, lastDeltaAt: 0 },
    reports: {}, lastReportId: null,
  };
  const SERIES_MAX = 180;

  function on(type, fn) { (listeners[type] = listeners[type] || []).push(fn); return () => off(type, fn); }
  function off(type, fn) { listeners[type] = (listeners[type] || []).filter(f => f !== fn); }
  function emit(type, ev) { for (const fn of (listeners[type] || [])) { try { fn(ev, S); } catch (e) { console.error('[lz] listener', type, e); } } }

  function newInc(o) {
    return { id: o.incidentId, category: o.category, title: o.title, severity: o.severity, detectedAt: o.detectedAt || Date.now(), ttdMs: o.ttdMs || 0, signals: o.signals || [],
      openClient: performance.now(), stages: {}, contain: [], attempts: {}, cur: 0, diagnosis: null, text: '', resolved: null, rolledBack: null, failed: null, patch: null, fresh: true };
  }
  function attempt(inc, n) { n = n || inc.cur || 1; return inc.attempts[n] || (inc.attempts[n] = { n, checks: {}, order: [], passed: null, reason: '', llm: null, patch: null }); }
  function computePhase() {
    const i = S.inc;
    let p = 'healthy';
    if (i && !i.resolved && !i.failed) {
      const c = i.stages.contain, d = i.stages.diagnose;
      p = (c && c.status === 'done') || d ? 'healing' : 'attack';
    } else if (i && i.failed) p = 'attack';
    else if (S.healedUntil > Date.now()) p = 'healed';
    else if (S.metrics && S.metrics.health === 'red') p = 'attack';
    else if (S.metrics && S.metrics.health === 'amber') p = 'degraded';
    if (p !== S.phase) { const prev = S.phase; S.phase = p; emit('phase', { phase: p, prev }); }
  }
  function pushSeries(k, t, v) { const a = S.series[k]; a.push({ t, v }); if (a.length > SERIES_MAX) a.shift(); }

  function handle(ev) {
    const fresh = Date.now() - (ev.t || Date.now()) < 5000;
    ev.fresh = fresh;
    switch (ev.type) {
      case 'snapshot': {
        Object.assign(S, { mode: ev.mode || S.mode, model: ev.model || S.model, activeSlot: ev.activeSlot || 'blue', health: ev.health || 'green', attacks: ev.attacks || [],
          blocked: ev.blocked || [], stats: ev.stats || S.stats, commits: ev.commits || [], incidents: ev.incidents || [], activeAttacks: {}, markers: [], healedUntil: 0 });
        S.series = { p95: [], p50: [], lag: [], heap: [], cache: [], err: [], rps: [] };
        S.inc = ev.incident ? newInc(ev.incident) : null; if (S.inc) S.inc.fresh = false;
        S.llm.streaming = false;
        break;
      }
      case 'metrics': {
        S.metrics = ev; S.health = ev.health; S.activeSlot = ev.slot || S.activeSlot; if (ev.blocked) S.blocked = ev.blocked;
        const t = ev.t;
        pushSeries('p95', t, ev.p95); pushSeries('p50', t, ev.p50); pushSeries('lag', t, ev.lagMs); pushSeries('heap', t, ev.heapMB); pushSeries('cache', t, ev.cacheSize); pushSeries('err', t, ev.errRate); pushSeries('rps', t, ev.rps);
        break;
      }
      case 'traffic': S.tc[ev.kind === 'attacker' ? 'attacker' : 'customer']++; if (ev.blocked) S.tc.blocked++; break;
      case 'attack.start': S.activeAttacks[ev.id] = { t: ev.t }; S.markers.push({ t: ev.t, kind: 'attack', label: ev.name }); break;
      case 'attack.stop': delete S.activeAttacks[ev.id]; break;
      case 'incident.open': {
        S.inc = newInc(ev); S.inc.fresh = fresh; S.inc.openClient = performance.now() - Math.max(0, Date.now() - ev.t);
        S.llm.streaming = false; S.markers.push({ t: ev.t, kind: 'open', label: ev.title });
        break;
      }
      case 'incident.stage': {
        const i = S.inc; if (!i || i.id !== ev.incidentId) break;
        const st = i.stages[ev.stage] || (i.stages[ev.stage] = {});
        if (ev.attempt) { i.cur = Math.max(i.cur, ev.attempt); st.attempt = ev.attempt; }
        if (ev.stage === 'diagnose' && ev.status === 'running' && ev.attempt > 1) { delete i.stages.patch; delete i.stages.verify; }
        if (ev.status === 'running') { st.startT = ev.tMs; st.dur = null; if (ev.stage === 'detect') st.startT = 0; }
        else st.dur = ev.tMs - (st.startT || 0);
        if (ev.stage === 'detect' && ev.status === 'done') st.dur = i.ttdMs;
        st.status = ev.status; st.detail = ev.detail; st.tMs = ev.tMs; i.lastTMs = ev.tMs; i.lastTClient = performance.now();
        if (ev.stage === 'resolved' && ev.status === 'done') st.status = 'done';
        break;
      }
      case 'contain': { const i = S.inc; if (i && i.id === ev.incidentId) i.contain.push(ev); break; }
      case 'llm.start': { const i = S.inc; if (!i) break; i.cur = Math.max(i.cur, ev.attempt || 1); const a = attempt(i, ev.attempt); a.llm = { model: ev.model, mode: ev.mode }; i.text = ''; S.llm.model = ev.model; S.llm.mode = ev.mode; S.llm.attempt = ev.attempt; S.llm.streaming = true; S.llm.chars = 0; S.llm.t0 = performance.now(); break; }
      case 'llm.delta': { const i = S.inc; if (i) i.text += ev.text; S.llm.streaming = true; S.llm.lastDeltaAt = performance.now(); S.llm.chars = (S.llm.chars || 0) + ev.text.length; break; }
      case 'llm.done': { const i = S.inc; S.llm.streaming = false; Object.assign(S.llm, { modelServed: ev.modelServed, tps: ev.tps, tokensOut: ev.tokensOut, tokensIn: ev.tokensIn, ms: ev.ms, attempt: ev.attempt }); if (i) { const a = attempt(i, ev.attempt); a.llm = Object.assign(a.llm || {}, ev); } break; }
      case 'diagnosis': { const i = S.inc; if (i) i.diagnosis = ev; break; }
      case 'patch': { const i = S.inc; if (i) { i.cur = Math.max(i.cur, ev.attempt || 1); attempt(i, ev.attempt).patch = ev; i.patch = ev; } break; }
      case 'gate.check': {
        const i = S.inc; if (!i) break; const a = attempt(i, ev.attempt);
        if (!a.checks[ev.check]) a.order.push(ev.check);
        a.checks[ev.check] = { status: ev.status, detail: ev.detail, ms: ev.ms };
        break;
      }
      case 'gate.result': { const i = S.inc; if (!i) break; const a = attempt(i, ev.attempt); a.passed = ev.passed; a.reason = ev.reason; break; }
      case 'deploy': { S.activeSlot = ev.to; S.commits = [{ ...ev.commit, t: ev.t }, ...S.commits.filter(c => c.sha !== ev.commit.sha)]; const i = S.inc; if (i) i.deploy = ev; break; }
      case 'incident.resolved': {
        const i = S.inc; if (i && i.id === ev.incidentId) i.resolved = ev; S.lastResolved = ev;
        S.markers.push({ t: ev.t, kind: 'resolved', label: 'healed' });
        const sum = { incidentId: ev.incidentId, title: i ? i.title : ev.incidentId, category: i ? i.category : '', severity: i ? i.severity : '', status: 'resolved', totalMs: ev.timings.totalMs, model: ev.model, attempts: ev.attempts, commit: ev.commit, reportId: ev.reportId, t: ev.t };
        S.incidents = [sum, ...S.incidents.filter(x => x.incidentId !== ev.incidentId)];
        const n = S.incidents.filter(x => x.status === 'resolved').length;
        S.stats = { incidentsResolved: Math.max(n, S.stats.incidentsResolved), avgMttrMs: Math.round(S.incidents.filter(x => x.totalMs).reduce((s, x) => s + x.totalMs, 0) / Math.max(1, S.incidents.filter(x => x.totalMs).length)) };
        if (fresh) S.healedUntil = Date.now() + 7000;
        S.lastReportId = ev.reportId; S.llm.streaming = false;
        break;
      }
      case 'incident.rolled_back': { const i = S.inc; if (i) i.rolledBack = ev; S.markers.push({ t: ev.t, kind: 'rollback', label: 'rolled back' }); break; }
      case 'incident.failed': { const i = S.inc; if (i) i.failed = ev; S.llm.streaming = false; break; }
      case 'report': S.reports[ev.reportId] = ev.markdown; S.lastReportId = ev.reportId; break;
      case 'mode': S.mode = ev.mode; if (ev.model) S.model = ev.model; break;
      case 'reset': {
        S.inc = null; S.incidents = []; S.stats = { incidentsResolved: 0, avgMttrMs: 0 }; S.blocked = []; S.activeAttacks = {}; S.healedUntil = 0; S.markers = []; S.commits = S.commits.slice(-1);
        S.llm = { model: null, modelServed: null, tps: null, tokensOut: null, tokensIn: null, ms: null, mode: null, attempt: 0, streaming: false, lastDeltaAt: 0 }; S.lastResolved = null; S.tc = { customer: 0, attacker: 0, blocked: 0 };
        break;
      }
    }
    computePhase();
    emit(ev.type, ev); emit('*', ev);
  }

  /* ---------- SSE with reconnect + watchdog ---------- */
  let es = null, lastMsg = 0, retry = 800, bannerTimer = null;
  function setConn(ok) {
    if (S.connected === ok) return;
    S.connected = ok; if (ok) S.everConnected = true;
    clearTimeout(bannerTimer);
    if (!ok) bannerTimer = setTimeout(() => emit('conn', { ok: false, banner: true }), 1200);
    emit('conn', { ok, banner: !ok && S.everConnected });
  }
  /* polling fallback: some tunnels/proxies buffer SSE, so if no event arrives soon, poll /api/poll instead */
  let polling = false, pollSince = -1, gotAny = false;
  function startPoll() {
    if (polling) return; polling = true; S.transport = 'poll'; try { if (es) es.close(); } catch (e) {}
    const tick = async () => {
      try {
        const r = await fetch(BASE + '/api/poll?since=' + pollSince, { cache: 'no-store' }); const j = await r.json();
        lastMsg = performance.now(); if (!S.connected) setConn(true);
        for (const e of j.events) { try { handle(e); } catch (err) { console.error('[lz] bad event', err); } }
        pollSince = j.last;
      } catch (e) { setConn(false); }
      setTimeout(tick, 450);
    };
    tick();
  }
  function connect() {
    if (polling) return;
    try { if (es) es.close(); } catch (e) {}
    es = new EventSource(BASE + '/api/events');
    es.onopen = () => { retry = 800; lastMsg = performance.now(); setConn(true); };
    setTimeout(() => { if (!gotAny && !polling) startPoll(); }, 3500);
    es.onmessage = m => { gotAny = true; lastMsg = performance.now(); if (!S.connected) setConn(true); try { handle(JSON.parse(m.data)); } catch (e) { console.error('[lz] bad event', e); } };
    es.onerror = () => { setConn(false); try { es.close(); } catch (e) {} setTimeout(connect, retry); retry = Math.min(retry * 1.6, 5000); };
  }
  setInterval(() => { if (S.connected && performance.now() - lastMsg > 7000) { setConn(false); connect(); } computePhase(); }, 1000);

  /* ---------- REST ---------- */
  async function post(p, body) {
    try { const r = await fetch(BASE + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); let j = null; try { j = await r.json(); } catch (e) {} return { ok: r.ok, status: r.status, data: j }; }
    catch (e) { return { ok: false, status: 0, error: String(e) }; }
  }
  const api = {
    attack: id => post('/api/attack/' + id), stop: id => post('/api/attack/' + id + '/stop'), reset: () => post('/api/reset'), mode: m => post('/api/mode', { mode: m }),
    async report(id) { if (S.reports[id]) return S.reports[id]; try { const r = await fetch(BASE + '/api/report/' + id); if (r.ok) { const t = await r.text(); S.reports[id] = t; return t; } } catch (e) {} return null; },
    async config() { try { return await (await fetch(BASE + '/api/config')).json(); } catch (e) { return null; } },
  };

  const fmt = {
    ms(v) { if (v == null || isNaN(v)) return '—'; return v >= 1000 ? (v / 1000).toFixed(v >= 10000 ? 1 : 2) + ' s' : Math.round(v) + ' ms'; },
    sec(v, d = 1) { return (v / 1000).toFixed(d); },
    clock(v) { v = Math.max(0, v); const m = Math.floor(v / 60000), s = (v % 60000) / 1000; return String(m).padStart(2, '0') + ':' + s.toFixed(1).padStart(4, '0'); },
    num(v) { return v == null ? '—' : Math.round(v).toLocaleString('en-US'); },
    model(m) { if (!m) return '—'; return String(m).split('/').pop(); },
    mttr(v) { if (!v) return '—'; return v < 60000 ? (v / 1000).toFixed(1) + 's' : Math.floor(v / 60000) + 'm ' + Math.round((v % 60000) / 1000) + 's'; },
  };

  window.LZ = { S, on, off, emit, api, fmt, handle, BASE };
  window.addEventListener('load', connect);
})();

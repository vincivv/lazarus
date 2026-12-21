/* War room: all live panels. Pure DOM, rAF-batched writes, capped lists. */
(function () {
  const S = LZ.S, fmt = LZ.fmt, _stub = {}, $ = id => document.getElementById(id) || _stub[id] || (_stub[id] = document.createElement('div')), qa = (s, r) => [...(r || document).querySelectorAll(s)];
  const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const ic = (n, c) => `<svg class="ico ${c || ''}"><use href="#i-${n}"/></svg>`;
  const HUMAN_MS = 47 * 60 * 1000;

  /* ---------- tween helper: smooth number counters ---------- */
  const nums = [];
  function Num(el, f, speed) { const o = { el, f: f || (v => Math.round(v).toLocaleString('en-US')), v: 0, t: 0, txt: '', speed: speed || 7, set(t, snap) { o.t = t; if (snap) o.v = t; } }; nums.push(o); return o; }
  LZ.loop.add(dt => { for (const o of nums) { if (o.v === o.t) continue; o.v += (o.t - o.v) * Math.min(1, dt * o.speed); if (Math.abs(o.t - o.v) < Math.max(0.004, Math.abs(o.t) * 0.0008)) o.v = o.t; const s = o.f(o.v); if (s !== o.txt) { o.txt = s; o.el.innerHTML = s; } } });
  LZ.Num = Num;

  /* ---------- toasts / flashes ---------- */
  function toast(html, ms) { const t = document.createElement('div'); t.className = 'toast'; t.innerHTML = html; $('toasts').appendChild(t); setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 320); }, ms || 3200); while ($('toasts').children.length > 4) $('toasts').firstChild.remove(); }
  function flash(green) { const f = $('flash'); f.classList.toggle('green', !!green); f.classList.remove('go'); void f.offsetWidth; f.classList.add('go'); }
  LZ.toast = toast;

  /* =============== RED TEAM =============== */
  const FALLBACK = [
    { id: 'redos', name: 'ReDoS Search', blurb: 'One crafted query freezes the event loop', severity: 'critical', icon: 'hourglass' },
    { id: 'cachebomb', name: 'Cache Bomb', blurb: '400 req/s of unique URLs eat all memory', severity: 'high', icon: 'bomb' },
    { id: 'schemadrift', name: 'Silent Schema Drift', blurb: 'Payments API changes shape. HTTP stays 200', severity: 'high', icon: 'drift' },
    { id: 'traversal', name: 'Path Traversal', blurb: 'Probes ../../.env to steal secrets', severity: 'critical', icon: 'key' },
  ];
  const ICONS = { redos: 'hourglass', cachebomb: 'bomb', schemadrift: 'drift', traversal: 'key' };
  function renderAttacks() {
    const list = S.attacks.length ? S.attacks : FALLBACK;
    $('attacks').innerHTML = list.map((a, i) => `<button class="atk" data-id="${esc(a.id)}" title="Launch ${esc(a.name)} (${i + 1})">
      <span class="ai">${ICONS[a.id] ? ic(ICONS[a.id]) : esc(a.icon || '⚡')}</span>
      <span><span class="an">${esc(a.name)}<span class="sev ${a.severity === 'critical' ? 'crit' : 'high'}" title="${esc(a.severity)}"><i></i><i></i><i></i></span></span><span class="ab">${esc(a.blurb)}</span></span>
      <span class="go"><kbd>${i + 1}</kbd><span class="stop chip chip-red">${ic('stop')}STOP</span></span><span class="prog"></span></button>`).join('');
    updateAttacks();
  }
  function updateAttacks() {
    const busy = !!(S.inc && !S.inc.resolved && !S.inc.failed);
    qa('.atk').forEach(b => {
      const on = !!S.activeAttacks[b.dataset.id];
      if (b.classList.contains('active') !== on) b.classList.toggle('active', on);
      b.disabled = busy && !on;
    });
  }
  $('attacks').addEventListener('click', e => { const b = e.target.closest('.atk'); if (!b || b.disabled) return; launch(b.dataset.id); });
  async function launch(id) {
    if (!id) return;
    const b = document.querySelector(`.atk[data-id="${id}"]`);
    if (S.activeAttacks[id]) { LZ.api.stop(id); return; }
    if (b && b.disabled) { toast(ic('warn') + 'Incident already in progress'); return; }
    const r = await LZ.api.attack(id);
    if (!r.ok) toast(ic('warn') + (r.status === 409 ? 'Incident already in progress' : r.status === 0 ? 'Control plane unreachable' : 'Could not launch (' + r.status + ')'));
  }
  LZ.launch = launch;
  async function doReset() { const r = await LZ.api.reset(); if (r.ok) toast(ic('reset') + 'Reset to vulnerable baseline'); else toast(ic('warn') + 'Reset failed'); }
  LZ.reset = doReset;
  $('btn-reset').addEventListener('click', doReset);
  /* Mode is decided by the backend (live iff an API key is configured). Read-only label, no switch. */
  function updateBrain() {
    const live = S.mode === 'live', name = 'NEXUS ' + String(S.model || 'auto').split('/').pop().toUpperCase();
    $('mode-label').innerHTML = live ? `<b>${esc(name)}</b><span class="sepdot"></span><span class="ml-live">live</span>` : `<b>RECORDED</b><span class="sepdot"></span><span>replay</span>`;
    $('mode-label').title = live ? 'Real calls to Fireworks Nexus Auto (model=' + (S.model || 'auto') + '). Decided by the server: an API key is configured.' : 'Pre-recorded model outputs, replayed. Set FIREWORKS_API_KEY on the server to go live.';
    $('mode-label').className = 'mode-label ' + (live ? 'is-live' : 'is-rec');
    const m = $('tr-mode'); m.textContent = live ? 'LIVE' : 'RECORDED'; m.className = 'chip ' + (live ? 'chip-green' : 'chip-amber');
  }

  /* =============== SHOP IFRAME =============== */
  let shopUrl = 'http://localhost:7001/', shopUp = null, frameLoaded = false;
  const frame = $('shop-frame');
  function loadFrame() { frame.src = shopUrl; frameLoaded = true; }
  async function probe() {
    const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 2500); let up = false;
    try { await fetch(shopUrl, { mode: 'no-cors', cache: 'no-store', signal: ctl.signal }); up = true; } catch (e) { up = false; }
    clearTimeout(to);
    if (up !== shopUp) { shopUp = up; $('shop-ph').classList.toggle('show', !up); if (up) loadFrame(); }
    updateShopChip();
  }
  function updateShopChip() {
    const c = $('shop-state'); let cls = 'chip', txt = 'live', dot = 'c-green';
    if (shopUp === false) { txt = 'offline'; dot = ''; } else if (S.phase === 'attack' || S.health === 'red') { cls += ' chip-red'; txt = 'degraded'; dot = 'c-red'; } else if (S.health === 'amber') { cls += ' chip-amber'; txt = 'slow'; dot = ''; } else cls += ' chip-green';
    if (c._k !== cls + txt) { c._k = cls + txt; c.className = cls; c.innerHTML = `<i class="dot ${dot}"></i>${txt}`; }
    $('shop-ov').classList.toggle('on', shopUp !== false && (S.phase === 'attack' || S.health === 'red'));
    const sc = $('slot-chip'); sc.textContent = S.activeSlot; sc.classList.toggle('green', S.activeSlot === 'green');
  }
  LZ.api.config().then(c => { if (c && c.shopUrl) shopUrl = c.shopUrl; $('shop-open').href = shopUrl; probe(); setInterval(probe, 4000); });
  LZ.on('deploy', () => { if (shopUp) setTimeout(loadFrame, 500); });

  /* =============== STATUS / PHASE =============== */
  const PHASE_TXT = { healthy: 'HEALTHY', degraded: 'DEGRADED', attack: 'UNDER ATTACK', healing: 'HEALING', healed: 'HEALED' };
  const RING_L = { healthy: 'HEALTH', degraded: 'DEGRADED', attack: 'CRITICAL', healing: 'HEALING', healed: 'RECOVERED' };
  function applyPhase() {
    let p = S.phase; const cls = 'phase-' + p;
    if (!document.body.classList.contains(cls)) { document.body.className = document.body.className.replace(/phase-\w+/g, '').trim() + ' ' + cls; }
    const failed = S.inc && S.inc.failed; const txt = failed ? 'ESCALATED' : (PHASE_TXT[p] || 'HEALTHY');
    $('status-text').textContent = txt; $('hero-status').textContent = txt; $('ring-l').textContent = failed ? 'PAGED' : RING_L[p];
    updateShopChip(); updateAttacks();
  }
  const bootAt = performance.now();
  LZ.on('phase', e => {
    applyPhase();
    const fresh = performance.now() - bootAt > 4000;
    if (e.phase === 'attack' && e.prev !== 'attack' && fresh) { flash(false); const w = document.querySelector('.wr'); w.classList.remove('shake'); void w.offsetWidth; w.classList.add('shake'); }
    if (e.phase === 'healed' && fresh) flash(true);
  });

  /* =============== KPIs / RING / HERO NUMBERS =============== */
  const nRps = Num($('kpi-rps'), v => v.toFixed(1)), nOrders = Num($('kpi-orders')), nMttr = Num($('kpi-mttr'), v => v ? v.toFixed(1) + '<small>s</small>' : '—');
  const hRps = Num($('hero-rps'), v => Math.round(v)), hP95 = Num($('hero-p95'), v => Math.round(v) + '<small>ms</small>'), hOrders = Num($('hero-orders')), hHealed = Num($('hero-healed')), hMttr = Num($('hero-mttr'), v => v ? v.toFixed(1) + '<small style="font-size:.5em;color:var(--dim)">s</small>' : '—');
  const cP95 = Num($('cv-p95'), v => Math.round(v) + '<small style="font-size:10px;color:var(--dim)"> ms</small>'), cLag = Num($('cv-lag'), v => v.toFixed(v < 100 ? 1 : 0) + '<small style="font-size:10px;color:var(--dim)"> ms</small>');
  const cErr = Num($('cv-err'), v => (v * 100).toFixed(1) + '<small style="font-size:10px;color:var(--dim)"> %</small>');
  let heapTxt = '', score = 100, scoreShown = 100;
  const ticks = $('ring-ticks'); for (let i = 0; i < 40; i++) { const a = i / 40 * Math.PI * 2, r1 = 57, r2 = i % 5 ? 59 : 61; ticks.insertAdjacentHTML('beforeend', `<line x1="${60 + Math.cos(a) * r1}" y1="${60 + Math.sin(a) * r1}" x2="${60 + Math.cos(a) * r2}" y2="${60 + Math.sin(a) * r2}"/>`); }
  const ringN = $('ring-n'), ringFg = $('ring-fg');
  LZ.on('metrics', ev => {
    nRps.set(ev.rps); hRps.set(ev.rps); nOrders.set(ev.ordersTotal); hOrders.set(ev.ordersTotal); hP95.set(ev.p95); cP95.set(ev.p95); cLag.set(ev.lagMs); cErr.set(ev.errRate);
    const h = $('cv-heap'); const t = Math.round(ev.heapMB) + '<small style="font-size:10px;color:var(--dim)"> MB</small> <span style="color:var(--amber);font-size:11px;font-weight:600">· ' + fmt.num(ev.cacheSize) + '</span>'; if (t !== heapTxt) { heapTxt = t; h.innerHTML = t; }
    // composite health score
    let sc = 100 - Math.min(45, ev.lagMs / 22) - Math.min(35, ev.errRate * 420) - Math.min(25, Math.max(0, ev.p95 - 400) / 90) - Math.min(15, Math.max(0, ev.heapMB - 200) / 12);
    if (ev.health === 'amber') sc = Math.min(sc, 78); if (ev.health === 'red') sc = Math.min(sc, 42);
    score = Math.max(4, Math.round(sc));
    $('kpi-slot').textContent = ev.slot; $('kpi-block').textContent = (S.blocked.length ? S.blocked.length + ' blocked IP' + (S.blocked.length > 1 ? 's' : '') : 'no blocked IPs');
  });
  setInterval(() => { scoreShown += (score - scoreShown) * 0.35; const v = Math.round(scoreShown); if (ringN.textContent != v) ringN.textContent = v; ringFg.style.strokeDashoffset = (100 - scoreShown); }, 120);
  const clockEl = $('kpi-clock'), clockS = $('kpi-clock-s');
  setInterval(() => {
    const i = S.inc; let txt = '00:00.0', sub = 'standing by', run = false;
    if (i && !i.resolved && !i.failed) { txt = fmt.clock(performance.now() - i.openClient + i.ttdMs); sub = i.stages.contain && i.stages.contain.status === 'done' ? 'healing in progress' : 'incident active'; run = true; }
    else if (i && i.resolved) { txt = fmt.clock(i.resolved.timings.totalMs); sub = 'healed automatically'; }
    else if (i && i.failed) { txt = fmt.clock(performance.now() - i.openClient + i.ttdMs); sub = 'escalated to human'; }
    if (clockEl.textContent !== txt) clockEl.textContent = txt; if (clockS.textContent !== sub) clockS.textContent = sub; clockEl.classList.toggle('run', run);
    updatePipeTimers();
  }, 100);
  function updateStats() { const m = S.stats.avgMttrMs / 1000; nMttr.set(m); hMttr.set(m); hHealed.set(S.stats.incidentsResolved); $('hero-mttr-sub').textContent = m ? 'assumed human baseline: 47 min · ' + Math.round(HUMAN_MS / S.stats.avgMttrMs) + '× faster' : 'assumed human baseline: 47 min'; }
  ['snapshot', 'incident.resolved', 'reset'].forEach(t => LZ.on(t, updateStats));

  /* =============== PIPELINE =============== */
  const STAGES = [['detect', 'Detect', 'radar'], ['contain', 'Contain', 'shield'], ['diagnose', 'Diagnose', 'brain'], ['patch', 'Patch', 'code'], ['verify', 'Verify', 'flask'], ['promote', 'Promote', 'rocket'], ['watch', 'Watch', 'eye']];
  $('pipe-track').innerHTML = STAGES.map(([k, n, i]) => `<div class="pstep" data-s="${k}"><div class="pbub">${ic(i)}</div><div class="pname">${n}</div><div class="pms">—</div></div>`).join('');
  const pEls = {}; qa('.pstep').forEach(e => pEls[e.dataset.s] = { e, ms: e.querySelector('.pms'), k: '' });
  function updatePipe() {
    const i = S.inc;
    for (const [k] of STAGES) {
      const el = pEls[k], st = i && i.stages[k]; let cls = 'pstep', txt = '—';
      if (st) {
        cls += ' ' + st.status; if (st.status === 'running') txt = fmt.ms(Math.max(0, performance.now() - i.openClient - (st.startT || 0))); else if (st.dur != null) txt = fmt.ms(st.dur);
        if (st.attempt > 1 && (k === 'diagnose' || k === 'patch' || k === 'verify')) txt += ' ·' + st.attempt;
      }
      if (el.k !== cls) { el.k = cls; el.e.className = cls; } if (el.ms.textContent !== txt) el.ms.textContent = txt;
    }
  }
  function updatePipeTimers() { const i = S.inc; if (!i || i.resolved || i.failed) return; for (const [k] of STAGES) { const st = i.stages[k]; if (st && st.status === 'running') { const t = fmt.ms(Math.max(0, performance.now() - i.openClient - (st.startT || 0))) + (st.attempt > 1 ? ' ·' + st.attempt : ''); if (pEls[k].ms.textContent !== t) pEls[k].ms.textContent = t; } } }
  ['incident.open', 'incident.stage', 'incident.resolved', 'snapshot', 'reset', 'incident.failed'].forEach(t => LZ.on(t, updatePipe));

  /* =============== TRAFFIC TICKER =============== */
  const tkList = $('tk-list'); let tkQ = [], tkLast = 0;
  LZ.on('traffic', ev => { if (tkQ.length < 60) tkQ.push(ev); });
  LZ.loop.add((dt, now) => {
    if (now - tkLast < 90) return; tkLast = now;
    if (!tkQ.length) return;
    const batch = tkQ.splice(0, 5); tkQ.length = Math.min(tkQ.length, 20); let html = '';
    for (const e of batch.reverse()) {
      const cls = 'tk' + (e.kind === 'attacker' ? ' att' : '') + (e.blocked ? ' blk' : '') + (e.status >= 500 ? ' s5' : e.status >= 400 ? ' bad' : '');
      html += `<div class="${cls}"><i></i><span>${esc(e.method)}</span><span class="p">${esc(e.path)}</span><span class="s">${e.blocked ? 'BLK' : e.status}</span><span class="m">${Math.round(e.ms)}ms</span><span class="c">${esc(e.client)}</span></div>`;
    }
    tkList.insertAdjacentHTML('afterbegin', html); while (tkList.children.length > 28) tkList.lastChild.remove();
    $('tk-c').textContent = fmt.num(S.tc.customer); $('tk-a').textContent = fmt.num(S.tc.attacker);
  });

  /* =============== LEDGER =============== */
  function renderLedger() {
    const L = $('ld-list'); let h = '';
    const i = S.inc;
    if (i && !i.resolved) h += `<div class="ld ${i.failed ? 'failed' : i.rolledBack ? 'rolled' : 'open'}"><span class="li">${ic(i.failed ? 'x' : 'bolt')}</span><div><div class="lt">${esc(i.title)}</div><div class="lm"><span>${esc(i.category)}</span><span>${esc(i.id)}</span><span>${i.failed ? 'escalated' : i.rolledBack ? 'rolled back' : 'healing…'}</span></div></div><div class="lr"><b style="color:var(--amber)">LIVE</b></div></div>`;
    const done = S.incidents.slice(0, 6);
    for (const x of done) {
      h += `<div class="ld" data-r="${esc(x.reportId || '')}" title="Open postmortem"><span class="li">${ic(x.status === 'failed' ? 'x' : 'check')}</span><div><div class="lt">${esc(x.title)}</div><div class="lm"><span>${esc(x.category || '')}</span>${x.attempts ? `<span>${x.attempts} attempt${x.attempts > 1 ? 's' : ''}</span>` : ''}<span class="mono">${esc(fmt.model(x.model))}</span></div></div><div class="lr"><b>${x.totalMs ? fmt.mttr(x.totalMs) : '—'}</b><span>${esc(x.commit && x.commit.sha || '')}</span></div></div>`;
    }
    const shown = new Set(S.incidents.map(x => x.commit && x.commit.sha));
    for (const c of S.commits.filter(c => !shown.has(c.sha)).slice(0, Math.max(1, 7 - done.length))) h += `<div class="ld commit"><span class="li">${ic('git')}</span><div><div class="lt">${esc(c.message)}</div><div class="lm"><span>baseline</span></div></div><div class="lr"><span>${esc(c.sha)}</span></div></div>`;
    if (!i && !done.length) h = `<div class="ld-empty"><div class="ld-empty-ic">${ic('shield', 'big')}</div><b>All quiet. No incidents yet.</b><span>Launch a red-team attack (keys <kbd>1</kbd>–<kbd>4</kbd>) and Lazarus will detect it, patch it, prove the fix and ship it. Every healed incident lands here with its MTTR and commit.</span></div>` + h;
    L.innerHTML = h; $('ledger-count').textContent = S.incidents.length + ' healed';
  }
  $('ld-list').addEventListener('click', e => { const r = e.target.closest('.ld[data-r]'); if (r && r.dataset.r) openReport(r.dataset.r); });
  ['snapshot', 'incident.open', 'incident.resolved', 'incident.failed', 'incident.rolled_back', 'deploy', 'reset'].forEach(t => LZ.on(t, renderLedger));

  /* =============== TRACE =============== */
  const tBody = $('trace-body'), tPre = $('trace-pre'), caret = $('trace-caret'), tEmpty = $('trace-empty'), tps = $('tr-tps');
  let stick = true; tBody.addEventListener('scroll', () => { stick = tBody.scrollHeight - tBody.scrollTop - tBody.clientHeight < 40; });
  let tPending = '', tCur = null, inCode = false, firstDeltaAt = 0, tDirty = false;
  function tSpan(cls) { const s = document.createElement('span'); if (cls) s.className = cls; tPre.appendChild(s); tCur = s; return s; }
  function tLine(text, cls) { const s = document.createElement('span'); s.className = cls || 'hd'; s.textContent = text + '\n'; s.style.display = 'block'; tPre.appendChild(s); tCur = null; tDirty = true; tEmpty.style.display = 'none'; }
  function tReset() { tPre.textContent = ''; tPending = ''; tCur = null; inCode = false; tEmpty.style.display = ''; caret.classList.remove('on'); }
  function tFlush() {
    if (!tPending) return;
    let txt = tPending; let keep = ''; const m = txt.match(/`{1,2}$/); if (m && S.llm.streaming) { keep = m[0]; txt = txt.slice(0, -keep.length); }
    tPending = keep; if (!txt) return;
    const parts = txt.split('```');
    parts.forEach((p, k) => { if (k > 0) { inCode = !inCode; tCur = null; if (inCode) tLineMark('```' + ''); } if (p) { if (!tCur) tSpan(inCode ? 'code' : ''); tCur.appendChild(document.createTextNode(p)); } });
    tDirty = true; tEmpty.style.display = 'none';
    while (tPre.childNodes.length > 400) tPre.removeChild(tPre.firstChild);
  }
  function tLineMark() { /* fence marker intentionally invisible; colour switch conveys it */ }
  LZ.loop.add(() => { if (tDirty || tPending) { tFlush(); if (stick) tBody.scrollTop = tBody.scrollHeight; tDirty = false; } });
  LZ.on('snapshot', tReset); LZ.on('reset', () => { tReset(); updateTraceChips(); });
  LZ.on('incident.open', ev => { tReset(); tLine(`▸ incident ${ev.incidentId} · ${ev.title}`, 'hd'); tLine('  signals: ' + ev.signals.map(s => `${s.label}=${s.value}${s.unit || ''}`).join(' · '), 'dimline'); });
  LZ.on('contain', ev => tLine(`▸ contain · ${ev.action} ${ev.target}`, 'hd'));
  LZ.on('llm.start', ev => { tPending = ''; tCur = null; inCode = false; firstDeltaAt = 0; tLine(`▸ attempt ${ev.attempt} · nexus/${ev.model} · ${ev.mode}`, 'hd'); caret.classList.add('on'); updateTraceChips(); });
  LZ.on('llm.delta', ev => { if (!firstDeltaAt) firstDeltaAt = performance.now(); tPending += ev.text; });
  LZ.on('llm.done', ev => { tFlush(); caret.classList.remove('on'); tLine(`✓ ${fmt.model(ev.modelServed)} · ${fmt.num(ev.tokensOut)} tok · ${ev.tps} tok/s · ${fmt.ms(ev.ms)}`, 'ok'); updateTraceChips(); });
  LZ.on('gate.result', ev => { if (!ev.passed) tLine(`✕ gate rejected attempt ${ev.attempt}: ${ev.reason}`, 'no'); else tLine(`✓ gate passed · attempt ${ev.attempt}`, 'ok'); });
  LZ.on('deploy', ev => tLine(`✓ promoted ${ev.from} → ${ev.to} · ${ev.commit.sha}`, 'ok'));
  LZ.on('incident.rolled_back', ev => tLine('↩ rolled back: ' + ev.reason, 'no')); LZ.on('incident.failed', ev => tLine('✕ failed: ' + ev.reason, 'no'));
  function updateTraceChips() {
    const l = S.llm, m = $('tr-model'); const name = l.modelServed ? fmt.model(l.modelServed) : (l.model || 'auto'); if (m.textContent !== name) m.textContent = name;
    if (!l.streaming) { tps.textContent = l.tps ? Math.round(l.tps) + ' tok/s' : '0 tok/s'; tps.classList.remove('live'); }
    $('tr-mode').className = 'chip ' + (S.mode === 'live' ? 'chip-green' : 'chip-amber'); $('tr-mode').textContent = S.mode === 'live' ? 'LIVE' : 'RECORDED';
  }
  setInterval(() => { if (S.llm.streaming && firstDeltaAt) { const el = (performance.now() - firstDeltaAt) / 1000; if (el > 0.25) { tps.textContent = Math.round((S.llm.chars / 3.6) / el) + ' tok/s'; tps.classList.add('live'); } } }, 250);
  LZ.on('mode', updateBrain); LZ.on('snapshot', () => { updateBrain(); updateTraceChips(); });

  /* =============== DIFF =============== */
  const dBody = $('diff-body'), dTabs = $('diff-tabs'); let dFiles = [], dSel = 0, dAttempt = 0;
  const KW = /(\/\/.*$)|('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`[^`]*`)|\b(const|let|var|function|return|if|else|throw|new|async|await|require|module|exports|for|of|in|try|catch|class|typeof|null|true|false)\b/g;
  function hl(s) { let o = '', last = 0, m; KW.lastIndex = 0; while ((m = KW.exec(s))) { o += esc(s.slice(last, m.index)); o += `<span class="${m[1] ? 'cm' : m[2] ? 'st' : 'kw'}">${esc(m[0])}</span>`; last = m.index + m[0].length; } return o + esc(s.slice(last)); }
  function renderDiff() {
    if (!dFiles.length) { dTabs.innerHTML = ''; $('diffstat').innerHTML = ''; dBody.innerHTML = '<div class="empty"><svg class="ico big"><use href="#i-code"/></svg><span>No patch yet</span></div>'; return; }
    const f = dFiles[dSel]; let a = 0, d = 0, html = '', k = 0;
    const lines = String(f.diff).split('\n');
    for (const l of lines) {
      let c = 'c', body = l;
      if (f.test) { c = 'a'; body = '+' + l; } else if (/^@@/.test(l)) c = 'h'; else if (/^\+/.test(l)) c = 'a'; else if (/^-/.test(l)) c = 'd';
      if (c === 'a') a++; if (c === 'd') d++;
      html += `<span class="dl ${c}" style="--k:${Math.min(k++, 24)}">${c === 'h' ? esc(body) : (c === 'c' ? ' ' : '') + hl(body)}</span>`;
    }
    dBody.innerHTML = html; dBody.scrollTop = 0;
    const att = S.inc && S.inc.attempts[dAttempt]; const verdict = att && att.passed === false ? 'no' : att && att.passed ? 'ck' : '';
    $('diffstat').innerHTML = `<span class="mono" style="color:var(--dim)">attempt ${dAttempt}</span> <span class="a">+${a}</span><span class="d">−${d}</span>`;
    dTabs.innerHTML = dFiles.map((x, i) => `<button class="tab ${i === dSel ? 'on' : ''} ${verdict === 'no' && !x.test ? 'x' : ''}" data-i="${i}">${x.test ? ic('flask') : ''}${esc(x.file.split('/').pop())}${verdict === 'no' && !x.test ? ' ✕' : verdict === 'ck' ? ' <span class="ck">✓</span>' : ''}</button>`).join('');
  }
  dTabs.addEventListener('click', e => { const b = e.target.closest('.tab'); if (b) { dSel = +b.dataset.i; renderDiff(); } });
  LZ.on('patch', ev => { dAttempt = ev.attempt; dFiles = ev.files.map(f => ({ file: f.file, diff: f.diff })); if (ev.regressionTest) dFiles.push({ file: ev.regressionTest.file, diff: ev.regressionTest.content, test: true }); dSel = 0; renderDiff(); });
  LZ.on('gate.result', () => { if (dFiles.length) { const keep = dBody.scrollTop; renderDiffTabsOnly(); dBody.scrollTop = keep; } });
  function renderDiffTabsOnly() { const att = S.inc && S.inc.attempts[dAttempt]; const verdict = att && att.passed === false ? 'no' : att && att.passed ? 'ck' : ''; dTabs.innerHTML = dFiles.map((x, i) => `<button class="tab ${i === dSel ? 'on' : ''} ${verdict === 'no' && !x.test ? 'x' : ''}" data-i="${i}">${x.test ? ic('flask') : ''}${esc(x.file.split('/').pop())}${verdict === 'no' && !x.test ? ' ✕' : verdict === 'ck' ? ' <span class="ck">✓</span>' : ''}</button>`).join(''); }
  LZ.on('incident.open', () => { dFiles = []; renderDiff(); }); LZ.on('reset', () => { dFiles = []; renderDiff(); }); LZ.on('snapshot', () => { dFiles = []; renderDiff(); });

  /* =============== GATE =============== */
  const CHECKS = [['unit_tests', 'Unit tests', '31 tests on the candidate'], ['regression_test', 'Regression test', 'new test must pass'], ['exploit_replay', 'Exploit replay', 'attack re-run on shadow slot'], ['traffic_diff', 'Traffic differential', '60 live requests vs old slot'], ['health_probe', 'Health probe', 'boot + /healthz']];
  $('gate-list').innerHTML = CHECKS.map(([k, n, h]) => `<div class="grow" data-c="${k}"><span class="gi"></span><div style="min-width:0"><div class="gname">${n}</div><div class="gdet">${h}</div></div><span class="gms"></span></div>`).join('');
  const gRows = {}; qa('.grow').forEach(r => gRows[r.dataset.c] = { e: r, gi: r.querySelector('.gi'), det: r.querySelector('.gdet'), ms: r.querySelector('.gms'), k: '', d: '' });
  let gSel = 0, gFollow = true;
  const GI = { pass: 'check', fail: 'x', warn: 'warn' };
  function updateGate() {
    const i = S.inc; let n = gSel; if (gFollow) { n = 0; if (i) { for (const a of Object.values(i.attempts)) if (Object.keys(a.checks).length) n = Math.max(n, a.n); if (!n) n = i.cur; } } const a = i && i.attempts[n];
    for (const [k, , hint] of CHECKS) {
      const r = gRows[k], c = a && a.checks[k]; const st = c ? c.status : ''; const cls = 'grow' + (st ? ' ' + st : '');
      if (r.k !== cls) { r.k = cls; r.e.className = cls; r.gi.innerHTML = GI[st] ? ic(GI[st]) : ''; }
      const d = c ? c.detail || '' : hint; if (r.d !== d) { r.d = d; r.det.textContent = d; r.det.title = d; }
      const ms = c && c.ms ? fmt.ms(c.ms) : ''; if (r.ms.textContent !== ms) r.ms.textContent = ms;
    }
    // attempt chips
    const att = i ? Object.values(i.attempts).filter(x => Object.keys(x.checks).length || x.passed != null) : [];
    const h = att.length > 1 || (att.length === 1 && att[0].passed != null) ? att.map(x => `<button class="att-tab ${x.n === n ? 'on' : ''} ${x.passed === true ? 'ok' : x.passed === false ? 'no' : ''}" data-n="${x.n}">#${x.n} ${x.passed === true ? '✓' : x.passed === false ? '✕' : '…'}</button>`).join('') : '';
    const ga = $('gate-attempts'); if (ga._h !== h) { ga._h = h; ga.innerHTML = h; }
  }
  $('gate-attempts').addEventListener('click', e => { const b = e.target.closest('.att-tab'); if (!b) return; const n = +b.dataset.n; gFollow = false; gSel = n; updateGate(); });
  ['gate.check', 'gate.result', 'incident.open', 'llm.start', 'snapshot', 'reset', 'patch'].forEach(t => LZ.on(t, ev => { if (t === 'llm.start' || t === 'incident.open' || t === 'reset' || t === 'snapshot') gFollow = true; updateGate(); }));
  const stamp = $('stamp');
  LZ.on('gate.result', ev => {
    if (!ev.fresh) return;
    stamp.className = 'stamp' + (ev.passed ? ' ok' : ''); $('stamp-t').textContent = ev.passed ? 'VERIFIED' : 'REJECTED'; void stamp.offsetWidth; stamp.classList.add('slam');
    if (!ev.passed) { flash(false); const p = $('gate-panel'); p.classList.remove('shake'); void p.offsetWidth; p.classList.add('shake'); const t = $('trace-panel'); t.style.borderColor = 'rgba(255,77,94,.6)'; setTimeout(() => t.style.borderColor = '', 1600); }
  });

  /* =============== MTTR CARD =============== */
  const mc = $('mttr-card'), mcTime = Num($('mc-time'), v => v.toFixed(1), 3.2);
  const SEG = [['detectMs', 'Detect', '#4cc9f0'], ['containMs', 'Contain', '#ff6b7a'], ['diagnoseMs', 'Diagnose', '#9d7bff'], ['patchMs', 'Patch', '#b9a6ff'], ['verifyMs', 'Verify', '#ffb020'], ['deployMs', 'Deploy', '#35f2a1']];
  function showMttr(ev) {
    const t = ev.timings, inc = S.inc;
    $('mc-title').textContent = inc ? inc.title : ev.incidentId; mcTime.set(0, true); $('mc-time').textContent = '0.0'; setTimeout(() => mcTime.set(t.totalMs / 1000), 350);
    $('mc-x').textContent = '≈ ' + Math.round(HUMAN_MS / t.totalMs).toLocaleString() + '× faster';
    const sum = SEG.reduce((s, [k]) => s + (t[k] || 0), 0) || 1;
    $('mc-bar').innerHTML = SEG.map(([k, , c]) => `<i style="background:${c};box-shadow:0 0 10px ${c}66"></i>`).join('');
    $('mc-legend').innerHTML = SEG.map(([k, n, c]) => `<span><i style="background:${c}"></i>${n} <b class="num" style="color:var(--text)">${fmt.ms(t[k])}</b></span>`).join('');
    const im = ev.impact || {};
    $('mc-meta').innerHTML = [`<span class="chip chip-violet mono">${esc(fmt.model(ev.model))}</span>`, `<span class="chip">${ev.attempts} attempt${ev.attempts > 1 ? 's' : ''}</span>`, ev.commit ? `<span class="chip mono">${ic('git')}${esc(ev.commit.sha)}</span>` : '', im.blockedRequests ? `<span class="chip chip-red">${fmt.num(im.blockedRequests)} attacks blocked</span>` : '', im.ordersAffected ? `<span class="chip chip-amber">${im.ordersAffected} orders quarantined</span>` : '', im.secretsRotated ? `<span class="chip chip-amber">${im.secretsRotated} secret rotated</span>` : ''].join('');
    mc._rid = ev.reportId; mc.hidden = false;
    requestAnimationFrame(() => requestAnimationFrame(() => qa('#mc-bar i').forEach((el, k) => { el.style.width = Math.max(2, (t[SEG[k][0]] || 0) / sum * 100) + '%'; })));
    confetti();
  }
  function confetti() { const host = mc.querySelector('.mttr-card-in'); qa('.confetti', host).forEach(x => x.remove()); const cols = ['#35f2a1', '#4cc9f0', '#9d7bff', '#ffb020', '#fff']; for (let i = 0; i < 46; i++) { const c = document.createElement('i'); c.className = 'confetti'; c.style.left = Math.random() * 100 + '%'; c.style.background = cols[i % cols.length]; c.style.animationDuration = 1.6 + Math.random() * 1.6 + 's'; c.style.animationDelay = Math.random() * .5 + 's'; c.style.transform = `rotate(${Math.random() * 360}deg)`; host.appendChild(c); setTimeout(() => c.remove(), 4200); } }
  LZ.on('incident.resolved', ev => { if (ev.fresh) { setTimeout(() => showMttr(ev), 700); } });
  const hideMttr = () => { mc.hidden = true; };
  $('mc-close').onclick = $('mc-dismiss').onclick = hideMttr; mc.addEventListener('click', e => { if (e.target === mc) hideMttr(); });
  $('mc-report').onclick = () => openReport(mc._rid);
  ['incident.open', 'reset', 'snapshot'].forEach(t => LZ.on(t, hideMttr));

  /* =============== MODAL =============== */
  const modal = $('modal');
  async function openReport(id) {
    id = id || S.lastReportId; if (!id) { toast(ic('doc') + 'No postmortem yet'); return; }
    $('modal-title').textContent = 'Postmortem · ' + id.replace(/^rep-/, ''); $('modal-body').innerHTML = '<p class="dim">Loading…</p>'; modal.hidden = false;
    const md = await LZ.api.report(id); $('modal-body').innerHTML = md ? renderMarkdown(md) : '<p class="dim">Report not available.</p>';
  }
  LZ.openReport = openReport;
  const closeModal = () => { modal.hidden = true; };
  $('modal-close').onclick = closeModal; modal.addEventListener('click', e => { if (e.target === modal) closeModal(); });
  qa('[data-close]').forEach(b => b.onclick = () => { $(b.dataset.close).hidden = true; });
  LZ.closeAll = () => { closeModal(); $('help').hidden = true; hideMttr(); };

  /* =============== misc live wiring =============== */
  ['attack.start', 'attack.stop', 'snapshot', 'incident.open', 'incident.resolved', 'incident.failed', 'reset'].forEach(t => LZ.on(t, () => { updateAttacks(); applyPhase(); }));
  LZ.on('metrics', () => updateShopChip());
  LZ.on('snapshot', () => { renderAttacks(); updateStats(); renderLedger(); updateBrain(); });
  LZ.on('reset', () => { updateStats(); updateGate(); updatePipe(); nOrders.set(0); });
  LZ.on('incident.open', ev => { if (ev.fresh) toast(ic('warn') + 'Incident detected · ' + esc(ev.title), 3800); });
  LZ.on('incident.rolled_back', ev => toast(ic('reset') + 'Rolled back · ' + esc(ev.reason), 4200)); LZ.on('incident.failed', ev => toast(ic('x') + 'Escalated to human · ' + esc(ev.reason), 5000));
  renderAttacks(); renderLedger(); updateBrain(); updateGate(); updatePipe(); applyPhase(); LZ.initCharts();
  LZ.on('conn', e => { $('conn-banner').hidden = !(e.banner && !e.ok); const c = $('conn-chip'); c.classList.toggle('ok', e.ok); c.classList.toggle('bad', !e.ok); $('conn-text').textContent = e.ok ? 'connected' + (S.transport === 'poll' ? ' · poll' : '') : (S.everConnected ? 'reconnecting' : 'connecting'); });
})();

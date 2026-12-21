/* Landing sections: how-it-works flow, incident cards, nexus live numbers, section nav. */
(function () {
  const S = LZ.S, fmt = LZ.fmt, $ = id => document.getElementById(id);
  const ic = n => `<svg class="ico"><use href="#i-${n}"/></svg>`;

  /* ---- flow ---- */
  const FLOW = [['radar', 'Detect', 'telemetry only'], ['shield', 'Contain', 'block in ms'], ['brain', 'Diagnose', 'LLM root cause'], ['code', 'Patch', 'fix + test'], ['flask', 'Verify', 'shadow gate'], ['rocket', 'Promote', 'blue / green'], ['eye', 'Watch', 'auto rollback']];
  $('flow').innerHTML = FLOW.map(([i, n, s], k) => `<div class="fnode" style="--i:${k}" data-k="${k}"><div class="fbox">${ic(i)}<span class="fnum">${k + 1}</span></div><b>${n}</b><small>${s}</small></div>`).join('');
  const fnodes = [...document.querySelectorAll('.fnode')], STG = ['detect', 'contain', 'diagnose', 'patch', 'verify', 'promote', 'watch'];
  function flowLive() {
    const i = S.inc; let cur = -1;
    if (i && !i.resolved) STG.forEach((k, n) => { const st = i.stages[k]; if (st && st.status === 'running') cur = n; });
    $('flow').classList.toggle('active', cur >= 0); fnodes.forEach((n, k) => n.classList.toggle('live', k === cur));
  }
  ['incident.stage', 'incident.open', 'incident.resolved', 'snapshot', 'reset'].forEach(t => LZ.on(t, flowLive));

  /* ---- incident cards ---- */
  const CARDS = [
    { c: '#ff4d5e', icon: 'hourglass', name: 'ReDoS', tag: 'latency', anim: `<div class="anim a-redos"><div class="bar"><i></i></div><div class="q">GET /api/products?q=<span>aaaaaaaaaaaaaaaaaaaaaaaaaaaa!</span></div><div class="tag">PATCHED</div><div class="lane">${'<i style="--i:' + [0, 1, 2, 3, 4, 5, 6, 7].join('"></i><i style="--i:') + '"></i>'}</div></div>`,
      s: [['hourglass', 'Loop frozen', 'one query, 4 s of CPU'], ['radar', 'Lag p99 1.8 s', 'health probe times out'], ['code', 'Linear regex', 'length cap + test']] },
    { c: '#ffb020', icon: 'bomb', name: 'Cache bomb', tag: 'memory', anim: `<div class="anim a-cache"><div class="cells">${Array.from({ length: 56 }, (_, i) => `<i style="--i:${i}"></i>`).join('')}</div><div class="mb"></div></div>`,
      s: [['bomb', 'Heap balloons', '400 unique URLs / s'], ['radar', 'Growth 40 MB/s', 'cache entries explode'], ['code', 'Bounded LRU', 'normalized cache key']] },
    { c: '#9d7bff', icon: 'drift', name: 'Schema drift', tag: 'data', anim: `<div class="anim a-drift"><div class="jb j1">{ "amount_cents": 4999 }</div><div class="jb j2">{ "charge": { "amount":<br>&nbsp;&nbsp;{ "value": 4999 } } }</div><div class="out"><span class="ok">$49.99</span><span class="bad">null</span><span class="http">HTTP 200</span></div></div>`,
      s: [['drift', 'Provider upgrades', 'orders saved with null'], ['radar', 'No errors at all', 'caught by charge logs'], ['code', 'Tolerant reader', 'v1 + v2, fail loudly']] },
    { c: '#4cc9f0', icon: 'key', name: 'Path traversal', tag: 'security', anim: `<div class="anim a-trav"><div class="path">GET /receipt?file=<span>../../.env</span></div><div class="tree">data/receipts/<br>&nbsp;&nbsp;receipt-1001.txt<br><span class="hit">.env  ← NW_SESSION_SECRET</span></div><div class="lock">${ic('lock')}</div></div>`,
      s: [['key', 'Secrets leak', 'canary token exfiltrated'], ['radar', 'Path outside dir', 'resolved ≠ receipts/'], ['code', 'Contain + rotate', 'prefix check, new key']] },
  ];
  $('inc-grid').innerHTML = CARDS.map(x => `<article class="icard" style="--c:${x.c}"><div class="icard-h"><span class="ib">${ic(x.icon)}</span><b>${x.name}</b><span class="chip">${x.tag}</span></div>${x.anim}<div class="steps">${x.s.map((s, i) => `<div class="step s${i + 1}"><span class="si">${ic(s[0])}</span><span><b>${s[1]}</b>${s[2]}</span></div>`).join('')}</div></article>`).join('');

  /* ---- nexus live ---- */
  const nxHot = () => { document.querySelectorAll('.nx-stat').forEach(e => { e.classList.add('hot'); setTimeout(() => e.classList.remove('hot'), 1600); }); };
  function nexus() {
    const l = S.llm; if (!l.modelServed) return;
    $('nx-model').textContent = fmt.model(l.modelServed); $('nx-tps').textContent = l.tps ? Math.round(l.tps) : '—'; $('nx-tok').textContent = fmt.num(l.tokensOut); $('nx-ms').textContent = fmt.ms(l.ms);
    const frontier = /claude|anthropic|opus|sonnet/i.test(l.modelServed);
    $('nx-route').textContent = `Nexus Auto → ${fmt.model(l.modelServed)} · ${frontier ? 'frontier tier' : 'open model, ultra-fast'}`; route = frontier ? 'p3' : 'p2';
  }
  let route = 'p2';
  LZ.on('llm.done', ev => { nexus(); if (ev.fresh) nxHot(); }); LZ.on('snapshot', nexus);
  const paths = ['p1', 'p2', 'p3', 'p4'].reduce((o, k) => (o[k] = $(k), o), {}), lens = {}; for (const k in paths) lens[k] = paths[k].getTotalLength();
  const dots = [$('nx-dot1'), $('nx-dot2'), $('nx-dot3')]; let tt = 0;
  LZ.loop.add(dt => {
    tt += dt * 0.42; const f = x => x - Math.floor(x);
    const put = (d, p, u) => { const pt = paths[p].getPointAtLength(lens[p] * u); d.setAttribute('cx', pt.x); d.setAttribute('cy', pt.y); d.style.opacity = Math.sin(Math.min(1, u) * Math.PI) * 1.4 > 1 ? 1 : Math.sin(u * Math.PI) * 1.4; };
    const u = f(tt); if (u < .4) put(dots[0], 'p1', u / .4); else put(dots[1], route, (u - .4) / .6);
    if (u < .4) dots[1].style.opacity = 0; else dots[0].style.opacity = 0;
    put(dots[2], 'p4', f(tt * .6 + .3));
  });

  /* ---- section nav ---- */
  const secs = ['hero', 'warroom', 'how', 'incidents', 'nexus'], links = document.querySelectorAll('[data-nav]');
  const io = new IntersectionObserver(es => { es.forEach(e => { if (e.isIntersecting && e.intersectionRatio > 0.5) { links.forEach(a => a.classList.toggle('on', a.dataset.nav === e.target.id && !a.classList.contains('brand'))); document.getElementById('nav').dataset.sec = e.target.id; } }); }, { threshold: [0.5, 0.6] });
  secs.forEach(id => io.observe($(id)));
  links.forEach(a => a.addEventListener('click', e => { e.preventDefault(); $(a.dataset.nav).scrollIntoView({ behavior: 'smooth' }); }));
  LZ.on('snapshot', () => { LZ.api.config().then(c => { if (c && c.repoUrl) $('gh-link').href = c.repoUrl; }); });
})();

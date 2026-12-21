/* Dashboard-only wiring (war.html): real KPI numbers, sparklines, req/s readout. Never invents data. */
(function () {
  const S = LZ.S, fmt = LZ.fmt, $ = id => document.getElementById(id) || document.createElement('i');
  const Num = LZ.Num, sm = t => `<small>${t}</small>`;
  const nTotal = Num($('dk-total')), nP95 = Num($('dk-p95'), v => Math.round(v) + sm('ms')), nHealed = Num($('dk-healed')), nBlocked = Num($('dk-blocked')), nPatches = Num($('dk-patches')), nTok = Num($('dk-tok'));
  const cRps = Num($('cv-rps'), v => v.toFixed(1) + '<small style="font-size:10px;color:var(--dim)"> req/s</small>');

  /* tokens: sum llm.done once per event id; replayed history is rebuilt after every snapshot */
  let seen = new Set(), tokens = 0, calls = 0;
  const resetTok = () => { seen = new Set(); tokens = 0; calls = 0; };
  LZ.on('snapshot', resetTok); LZ.on('reset', resetTok);
  LZ.on('llm.done', ev => { if (seen.has(ev.id)) return; seen.add(ev.id); tokens += (ev.tokensIn || 0) + (ev.tokensOut || 0); calls++; });

  /* availability this tab: share of metrics samples that were not red */
  let samples = 0, ok = 0, t0 = Date.now();
  LZ.on('metrics', ev => { samples++; if (ev.health !== 'red') ok++; });
  LZ.on('reset', () => { samples = 0; ok = 0; });

  function stats() {
    const m = S.metrics;
    nTotal.set(S.tc.customer + S.tc.attacker); nBlocked.set(S.tc.blocked);
    nHealed.set(S.stats.incidentsResolved);
    nPatches.set(S.commits.filter(c => /lazarus incident/i.test(c.message || '')).length);
    nTok.set(tokens);
    if (m) { nP95.set(m.p95); cRps.set(m.rps); $('dk-slot').innerHTML = `<span class="slot ${m.slot === 'green' ? 'g' : 'b'}">${m.slot}</span>`; }
    $('dk-tok-s').textContent = calls ? calls + ' call' + (calls > 1 ? 's' : '') + (S.mode === 'live' ? ' · live' : ' · replay') : 'no calls yet';
    $('dk-mttr-s').textContent = S.stats.avgMttrMs ? Math.round(47 * 60000 / S.stats.avgMttrMs) + '× vs 47m (assumed)' : 'vs 47m (assumed)';
  }
  LZ.on('metrics', stats); ['snapshot', 'reset', 'incident.resolved', 'deploy', 'traffic'].forEach(t => LZ.on(t, stats));
  setInterval(() => {
    const s = Math.floor((Date.now() - t0) / 1000), h = Math.floor(s / 3600), mm = Math.floor(s % 3600 / 60), ss = s % 60, p = n => String(n).padStart(2, '0');
    $('dk-up').textContent = (h ? h + ':' : '') + p(mm) + ':' + p(ss);
    $('dk-health').textContent = samples ? (ok === samples ? '100' : (ok / samples * 100).toFixed(1)) + '% healthy' : 'waiting for samples';
  }, 500);

  /* sparklines straight from the telemetry series */
  function spark(id, key, color, floor) {
    const cv = $(id); if (!cv.getContext) return; const ctx = cv.getContext('2d'); let w = 0, h = 0;
    const rs = () => { const r = cv.getBoundingClientRect(), d = Math.min(2, devicePixelRatio || 1); w = r.width; h = r.height; cv.width = w * d; cv.height = h * d; ctx.setTransform(d, 0, 0, d, 0, 0); };
    new ResizeObserver(rs).observe(cv); rs(); let mx = floor;
    LZ.loop.add(dt => {
      if (!w) return; ctx.clearRect(0, 0, w, h); const arr = S.series[key], now = Date.now(), win = 60000; if (arr.length < 2) { ctx.strokeStyle = 'rgba(255,255,255,.12)'; ctx.setLineDash([2, 3]); ctx.beginPath(); ctx.moveTo(0, h - 2); ctx.lineTo(w, h - 2); ctx.stroke(); ctx.setLineDash([]); return; }
      let m = floor; for (const p of arr) if (now - p.t < win) m = Math.max(m, p.v * 1.15); mx += (m - mx) * Math.min(1, dt * 4);
      const pts = []; for (const p of arr) { if (now - p.t > win) continue; pts.push([w * (1 - (now - p.t) / win), h - 2 - Math.min(1, p.v / mx) * (h - 4)]); }
      if (pts.length < 2) return; pts.push([w, pts[pts.length - 1][1]]);
      const col = S.phase === 'attack' ? LZ.colors.red : color;
      ctx.beginPath(); pts.forEach((q, i) => i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1])); ctx.strokeStyle = col; ctx.lineWidth = 1.6; ctx.lineJoin = 'round'; ctx.stroke();
      ctx.lineTo(w, h); ctx.lineTo(pts[0][0], h); ctx.closePath(); const g = ctx.createLinearGradient(0, 0, 0, h); g.addColorStop(0, LZ.rgba(col, .28)); g.addColorStop(1, LZ.rgba(col, 0)); ctx.fillStyle = g; ctx.fill();
      const l = pts[pts.length - 1]; ctx.fillStyle = col; ctx.beginPath(); ctx.arc(w - 2, l[1], 2 + Math.sin(performance.now() / 260) * .6, 0, 7); ctx.fill();
    });
  }
  spark('sp-rps', 'rps', LZ.colors.green, 5); spark('sp-p95', 'p95', LZ.colors.cyan, 50);

  /* customer-view link also in the nav */
  const navShop = $('shop-open-nav'); const so = $('shop-open');
  new MutationObserver(() => { navShop.href = so.href; }).observe(so, { attributes: true, attributeFilter: ['href'] });
  navShop.addEventListener('click', e => { if (!so.href || so.href.endsWith('#')) e.preventDefault(); });
  stats();
})();

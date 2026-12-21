/* Shared rAF loop + smooth time-series canvas charts (scrolling at 60 fps from 1 Hz data). */
(function () {
  const tasks = new Set();
  let last = performance.now();
  function frame(now) {
    const dt = Math.min(0.1, (now - last) / 1000); last = now;
    for (const fn of tasks) { try { fn(dt, now); } catch (e) { console.error('[raf]', e); } }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  LZ.loop = { add(fn) { tasks.add(fn); return () => tasks.delete(fn); } };

  const css = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const C = { green: '#35f2a1', red: '#ff4d5e', amber: '#ffb020', cyan: '#4cc9f0', violet: '#9d7bff' };
  LZ.colors = C;

  class Chart {
    constructor(el, cfg) {
      this.el = el; this.cv = el.querySelector('canvas'); this.ctx = this.cv.getContext('2d'); this.cfg = cfg;
      this.ymax = cfg.floor; this.ymax2 = 1; this.visible = true; this.w = 0; this.h = 0;
      new ResizeObserver(() => this.resize()).observe(el);
      new IntersectionObserver(e => { this.visible = e[0].isIntersecting; }, { threshold: 0 }).observe(el);
      this.resize(); LZ.loop.add((dt) => this.draw(dt));
    }
    resize() {
      const r = this.el.getBoundingClientRect(), d = Math.min(2, window.devicePixelRatio || 1);
      this.w = Math.max(10, r.width); this.h = Math.max(10, r.height);
      this.cv.width = Math.round(this.w * d); this.cv.height = Math.round(this.h * d); this.ctx.setTransform(d, 0, 0, d, 0, 0);
    }
    draw(dt) {
      if (!this.visible) return;
      const { ctx, w, h, cfg } = this, now = Date.now(), win = cfg.window || 75000;
      ctx.clearRect(0, 0, w, h);
      const padT = 34, padB = 10, padL = 0, padR = 0, ph = h - padT - padB;
      const X = t => padL + (w - padL - padR) * (1 - (now - t) / win);
      // auto-scale
      let mx = cfg.floor;
      const s0 = LZ.S.series[cfg.series[0].key]; const f0 = cfg.series[0].scale || 1;
      for (const p of s0) if (now - p.t < win) mx = Math.max(mx, p.v * f0 * 1.18);
      if (cfg.series[1] && !cfg.series[1].second) { for (const p of LZ.S.series[cfg.series[1].key]) if (now - p.t < win) mx = Math.max(mx, p.v * (cfg.series[1].scale || 1) * 1.18); }
      this.ymax += (mx - this.ymax) * Math.min(1, dt * 4);
      const Y = v => padT + ph - Math.min(1, v / this.ymax) * ph;
      // grid
      ctx.strokeStyle = 'rgba(255,255,255,.05)'; ctx.lineWidth = 1; ctx.beginPath();
      for (let i = 1; i <= 3; i++) { const y = Math.round(padT + ph * i / 4) + .5; ctx.moveTo(0, y); ctx.lineTo(w, y); }
      ctx.stroke();
      // axis labels (left = primary scale, right = secondary), time ticks, baseline
      const fv = v => { v = Math.max(0, v); return v >= 100 ? Math.round(v).toLocaleString('en-US') : v >= 10 ? v.toFixed(0) : v.toFixed(1); };
      ctx.font = '500 9px ui-monospace,Menlo,monospace'; ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = 'rgba(139,151,168,.62)'; ctx.textAlign = 'left';
      for (let i = 1; i <= 3; i++) { const y = Math.round(padT + ph * i / 4) + .5; const v = this.ymax * (1 - i / 4); if (i < 3) ctx.fillText(fv(v) + (cfg.unit ? ' ' + cfg.unit : ''), 6, y - 3); }
      const sec = cfg.series.find(x => x.second);
      if (sec) { ctx.fillStyle = 'rgba(255,176,32,.6)'; ctx.textAlign = 'right'; for (let i = 1; i < 3; i++) { const y = Math.round(padT + ph * i / 4) + .5; ctx.fillText(fv(this.ymax2 * (1 - i / 4)), w - 6, y - 3); } }
      ctx.fillStyle = 'rgba(139,151,168,.5)'; ctx.textAlign = 'center';
      for (const sx of [60, 30]) { const x = X(now - sx * 1000); ctx.fillText('-' + sx + 's', x, h - 1); ctx.strokeStyle = 'rgba(255,255,255,.035)'; ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, h - padB); ctx.stroke(); }
      ctx.textAlign = 'right'; ctx.fillText('now', w - 4, h - 1); ctx.textAlign = 'start';
      ctx.strokeStyle = 'rgba(255,255,255,.1)'; ctx.beginPath(); ctx.moveTo(0, h - padB + .5); ctx.lineTo(w, h - padB + .5); ctx.stroke();
      if (!LZ.S.series[cfg.series[0].key].length) { ctx.fillStyle = 'rgba(139,151,168,.7)'; ctx.font = '600 10px ui-monospace,Menlo,monospace'; ctx.textAlign = 'center'; ctx.fillText(LZ.S.connected ? 'waiting for telemetry…' : 'connecting to control plane…', w / 2, padT + ph / 2); ctx.textAlign = 'start'; }
      // threshold
      for (const th of cfg.thresholds || []) {
        const y = Y(th.v); if (th.v > this.ymax) continue;
        ctx.setLineDash([4, 5]); ctx.strokeStyle = 'rgba(255,77,94,.45)'; ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); ctx.setLineDash([]);
        ctx.fillStyle = 'rgba(255,120,130,.7)'; ctx.font = '600 9px ui-monospace,Menlo,monospace'; ctx.fillText(th.label, 8, y - 4);
      }
      // markers
      for (const m of LZ.S.markers) {
        if (m.kind === 'attack') continue; const x = X(m.t); if (x < 0 || x > w) continue;
        const col = m.kind === 'resolved' ? C.green : m.kind === 'rollback' ? C.amber : C.red;
        ctx.strokeStyle = col; ctx.globalAlpha = .55; ctx.setLineDash([3, 4]); ctx.beginPath(); ctx.moveTo(x, padT - 4); ctx.lineTo(x, h - padB); ctx.stroke(); ctx.setLineDash([]); ctx.globalAlpha = 1;
        ctx.fillStyle = col; ctx.beginPath(); ctx.arc(x, padT - 6, 3.2, 0, 7); ctx.fill();
      }
      // series
      cfg.series.forEach((s, si) => {
        const arr = LZ.S.series[s.key]; if (arr.length < 2) return;
        let ymax = this.ymax, sc = s.scale || 1;
        if (s.second) { let m2 = s.floor || 1; for (const p of arr) if (now - p.t < win) m2 = Math.max(m2, p.v * 1.2); this.ymax2 += (m2 - this.ymax2) * Math.min(1, dt * 4); ymax = this.ymax2; }
        const Ys = v => padT + ph - Math.min(1, (v * (s.second ? 1 : sc)) / ymax) * ph;
        const pts = []; for (const p of arr) { const x = X(p.t); if (x > -40) pts.push([x, Ys(p.v)]); }
        if (pts.length < 2) return;
        // extend to "now"
        const lastp = pts[pts.length - 1]; if (lastp[0] < w) pts.push([w, lastp[1]]);
        const path = new Path2D(); path.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length - 1; i++) { const mx2 = (pts[i][0] + pts[i + 1][0]) / 2, my = (pts[i][1] + pts[i + 1][1]) / 2; path.quadraticCurveTo(pts[i][0], pts[i][1], mx2, my); }
        path.lineTo(pts[pts.length - 1][0], pts[pts.length - 1][1]);
        // dynamic color: turn red when beyond first threshold
        let col = s.color; const th = (cfg.thresholds || [])[0];
        const latest = arr[arr.length - 1].v * (s.second ? 1 : sc);
        if (!s.second && si === 0 && th && latest > th.v) col = C.red;
        s._col = s._col || col; s._col = mixHex(s._col, col, Math.min(1, dt * 6));
        if (s.fill) {
          const fp = new Path2D(path); fp.lineTo(pts[pts.length - 1][0], h - padB); fp.lineTo(pts[0][0], h - padB); fp.closePath();
          const g = ctx.createLinearGradient(0, padT, 0, h); g.addColorStop(0, hexA(s._col, .32)); g.addColorStop(1, hexA(s._col, 0)); ctx.fillStyle = g; ctx.fill(fp);
        }
        ctx.lineWidth = s.w || 1.8; ctx.strokeStyle = s._col; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
        if (s.dash) ctx.setLineDash(s.dash); ctx.globalAlpha = s.alpha || 1;
        if (!s.dash) { ctx.shadowColor = s._col; ctx.shadowBlur = 8; }
        ctx.stroke(path); ctx.shadowBlur = 0; ctx.setLineDash([]); ctx.globalAlpha = 1;
        if (si === 0) { // pulsing head
          const [hx, hy] = pts[pts.length - 1], pr = 3 + Math.sin(performance.now() / 260) * 1;
          ctx.fillStyle = s._col; ctx.shadowColor = s._col; ctx.shadowBlur = 12; ctx.beginPath(); ctx.arc(Math.min(hx, w - 4), hy, pr, 0, 7); ctx.fill(); ctx.shadowBlur = 0;
        }
      });
    }
  }
  function hexRgb(h) { if (h[0] === 'r') return h.match(/\d+/g).map(Number); const n = parseInt(h.slice(1), 16); return [n >> 16, (n >> 8) & 255, n & 255]; }
  function hexA(h, a) { const [r, g, b] = hexRgb(h); return `rgba(${r | 0},${g | 0},${b | 0},${a})`; }
  function mixHex(a, b, k) { const A = hexRgb(a), B = hexRgb(b); return `rgb(${A.map((v, i) => (v + (B[i] - v) * k) | 0).join(',')})`; }
  LZ.mix = mixHex; LZ.rgba = hexA; LZ.hexRgb = hexRgb;

  LZ.initCharts = function () {
    const q = k => document.querySelector(`.chart[data-chart="${k}"]`);
    const cfgs = {
      p95: { floor: 60, unit: 'ms', thresholds: [{ v: 500, label: 'SLO 500ms' }], series: [{ key: 'p95', color: C.cyan, fill: true }, { key: 'p50', color: '#8aa0b8', w: 1.2, dash: [3, 4], alpha: .7 }] },
      lag: { floor: 30, unit: 'ms', thresholds: [{ v: 250, label: 'LAG 250ms' }], series: [{ key: 'lag', color: C.violet, fill: true }] },
      rps: { floor: 10, unit: 'req/s', series: [{ key: 'rps', color: C.green, fill: true }] },
      heap: { floor: 80, unit: 'MB', series: [{ key: 'heap', color: C.green, fill: true }, { key: 'cache', color: C.amber, second: true, floor: 100, w: 1.4, alpha: .9 }] },
      err: { floor: 1, unit: '%', thresholds: [{ v: 5, label: 'ERR 5%' }], series: [{ key: 'err', color: C.green, fill: true, scale: 100 }] },
    };
    for (const k in cfgs) { const el = q(k); if (el) new Chart(el, cfgs[k]); }
  };
})();

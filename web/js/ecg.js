/* Hero heartbeat: a scrolling ECG driven by real telemetry.
 * healthy -> steady sinus rhythm (rate follows rps), degraded -> irregular, attack -> chaos then flatline (red),
 * healing -> faint violet blips, healed -> strong green revival beats. */
(function () {
  const cv = document.getElementById('ecg'); if (!cv) return;
  const ctx = cv.getContext('2d');
  let W = 0, H = 0, ys = new Float32Array(0), visible = true;
  const SPEED = 140; // css px per second
  const g = (p, c, s) => Math.exp(-((p - c) * (p - c)) / (2 * s * s));
  const beat = p => 0.13 * g(p, .13, .035) - 0.09 * g(p, .205, .012) + 1.0 * g(p, .235, .010) - 0.26 * g(p, .265, .013) + 0.30 * g(p, .47, .055);
  function resize() {
    const r = cv.getBoundingClientRect(), d = Math.min(2, devicePixelRatio || 1);
    W = r.width; H = r.height; cv.width = Math.round(W * d); cv.height = Math.round(H * d); ctx.setTransform(d, 0, 0, d, 0, 0);
    const n = Math.ceil(W) + 2; if (ys.length !== n) { const o = ys; ys = new Float32Array(n); ys.set(o.subarray(Math.max(0, o.length - n))); }
  }
  new ResizeObserver(resize).observe(cv); resize();
  new IntersectionObserver(e => { visible = e[0].isIntersecting; }).observe(cv);

  const COL = { healthy: '#35f2a1', healed: '#35f2a1', degraded: '#ffb020', attack: '#ff4d5e', healing: '#9d7bff' };
  let col = COL.healthy, phase = 'healthy', phaseT = 0, bphase = 0, period = 0.9, acc = 0, amp = 1, lastRate = 16, pulse = 0;
  LZ.on('phase', e => { phase = e.phase; phaseT = 0; if (e.phase === 'healed') { amp = 1.5; pulse = 1; bphase = .15; } });

  function sample(dt) {
    phaseT += dt;
    const S = LZ.S, m = S.metrics, rps = m ? m.rps : lastRate; lastRate = rps;
    let y = 0;
    if (phase === 'attack' && phaseT > 2.4) { y = (Math.random() - .5) * 0.012; return y; }       // flatline
    if (phase === 'healing') { // faint, slow, struggling blips
      period = 1.5; bphase += dt / period; if (bphase >= 1) bphase -= 1; return beat(bphase) * 0.28 * (0.6 + 0.4 * Math.sin(phaseT * 2)) + (Math.random() - .5) * .012;
    }
    if (phase === 'attack') { // arrhythmia / fibrillation
      period = 0.28 + Math.random() * 0.02; bphase += dt / (0.3 + 0.25 * Math.sin(phaseT * 7)); if (bphase >= 1) bphase -= 1;
      return beat(bphase) * (0.6 + Math.random() * .9) * (phaseT > 1.6 ? Math.max(0, 1 - (phaseT - 1.6) / 0.8) : 1) + (Math.random() - .5) * 0.32 * (phaseT < 2 ? 1 : 0);
    }
    const bpm = 58 + Math.min(40, rps * 1.1);
    const target = 60 / bpm * (phase === 'degraded' ? (0.75 + Math.random() * .5) : 1);
    period += (target - period) * Math.min(1, dt * 3);
    bphase += dt / period; if (bphase >= 1) { bphase -= 1; if (phase === 'degraded') period = 0.55 + Math.random() * .6; }
    amp += (1 - amp) * Math.min(1, dt * 0.5);
    y = beat(bphase) * amp + (Math.random() - .5) * (phase === 'degraded' ? 0.03 : 0.008);
    return y;
  }

  LZ.loop.add((dt) => {
    if (!visible || !W) return;
    acc += dt * SPEED; const n = Math.floor(acc); acc -= n;
    if (n > 0) { ys.copyWithin(0, Math.min(n, ys.length)); for (let i = 0; i < Math.min(n, ys.length); i++) ys[ys.length - Math.min(n, ys.length) + i] = sample(dt / n); }
    const target = COL[phase] || COL.healthy; col = LZ.mix(col, target, Math.min(1, dt * 5));
    ctx.clearRect(0, 0, W, H);
    const mid = H * 0.56, A = H * 0.34;
    // sweep gradient stroke: faded tail -> bright head
    const gr = ctx.createLinearGradient(0, 0, W, 0); gr.addColorStop(0, LZ.rgba(col, 0)); gr.addColorStop(.35, LZ.rgba(col, .55)); gr.addColorStop(1, LZ.rgba(col, 1));
    ctx.lineWidth = 2.4; ctx.strokeStyle = gr; ctx.lineJoin = 'round'; ctx.shadowColor = col; ctx.shadowBlur = 16;
    ctx.beginPath(); for (let i = 0; i < ys.length; i++) { const x = i - 1, y = mid - ys[i] * A; i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); } ctx.stroke(); ctx.shadowBlur = 0;
    const hy = mid - ys[ys.length - 1] * A;
    ctx.fillStyle = '#fff'; ctx.shadowColor = col; ctx.shadowBlur = 20; ctx.beginPath(); ctx.arc(W - 3, hy, 3.4, 0, 7); ctx.fill(); ctx.shadowBlur = 0;
    if (pulse > 0) { // revival shockwave
      pulse -= dt * 0.8; const r = (1 - pulse) * W * 0.5; ctx.strokeStyle = LZ.rgba('#35f2a1', Math.max(0, pulse) * .6); ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(W - 3, hy, r, 0, 7); ctx.stroke();
    }
    if (phase === 'attack' && phaseT > 2.4) { ctx.fillStyle = LZ.rgba(col, .85); ctx.font = '700 11px ui-monospace,Menlo,monospace'; ctx.textAlign = 'center'; ctx.fillText('NO PULSE — SERVICE DOWN', W / 2, mid - 26 + Math.sin(performance.now() / 200) * 2); ctx.textAlign = 'start'; }
  });
})();

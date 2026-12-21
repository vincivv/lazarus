/* Keyboard shortcuts + presenter demo guide. */
(function () {
  const S = LZ.S, $ = id => document.getElementById(id);
  const IDS = ['redos', 'cachebomb', 'schemadrift', 'traversal'];
  const CAT = { latency: 'redos', memory: 'cachebomb', data: 'schemadrift', security: 'traversal' };

  function toWar() { const w = $('warroom'); if (w && Math.abs(w.getBoundingClientRect().top) > 120) w.scrollIntoView({ behavior: 'smooth' }); }
  document.addEventListener('keydown', e => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target; if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    const k = e.key.toLowerCase();
    if (k >= '1' && k <= '4') { toWar(); LZ.launch(IDS[+k - 1]); }
    else if (k === 'r') { LZ.reset(); }
    else if (k === 'p') { LZ.openReport(); }
    else if (k === 'd') { toggleDemo(); }
    else if (k === 'w') { toWar(); }
    else if (k === 'x') { poison(); }
    else if (k === '?' || (k === '/' && e.shiftKey)) { $('help').hidden = !$('help').hidden; }
    else if (k === 'escape') { LZ.closeAll(); }
  });

  /* ---- presenter: inject a fault so the next deployed patch regresses (shows auto-rollback) ---- */
  let armed = false;
  function setArmed(v) { armed = v; $('poison').classList.toggle('armed', v); $('poison-t').textContent = v ? 'armed: next patch will regress' : 'poison next patch'; }
  async function poison() {
    if (armed) return;
    try {
      const r = await fetch('/api/presenter/poison', { method: 'POST' });
      if (!r.ok) throw new Error(r.status);
      setArmed(true); if (LZ.toast) LZ.toast('☠ Fault injected (demo): the next deployed patch will regress, watch Lazarus roll it back', 4200);
    } catch (_) { if (LZ.toast) LZ.toast('Could not arm the fault (control plane unreachable)'); }
  }
  $('poison').onclick = poison;
  ['reset', 'incident.resolved', 'incident.failed'].forEach(t => LZ.on(t, () => setArmed(false)));

  /* ---- presenter overlay ---- */
  const CUES = {
    redos: ['ReDoS search', 'Watch the gate REJECT the first patch'],
    cachebomb: ['Cache bomb', 'Heap + cache chart, then restart'],
    schemadrift: ['Schema drift', 'HTTP 200 everywhere, data is wrong'],
    traversal: ['Path traversal', 'Secret leaked, rotated automatically'],
  };
  let demoOn = false;
  function toggleDemo() { demoOn = !demoOn; $('demo').hidden = !demoOn; renderDemo(); }
  $('demo-x').onclick = toggleDemo;
  function renderDemo() {
    if (!demoOn) return;
    const done = new Set(S.incidents.filter(x => x.status === 'resolved').map(x => CAT[x.category]));
    const busy = !!(S.inc && !S.inc.resolved);
    let now = IDS.find(id => !done.has(id));
    let html = IDS.map((id, i) => {
      const cls = done.has(id) ? 'done' : id === now ? 'now' + (busy ? ' busy' : '') : '';
      return `<li class="${cls}"><span class="n">${done.has(id) ? '✓' : i + 1}</span><span class="t">${CUES[id][0]}</span><kbd>${i + 1}</kbd><span class="cue">${busy && id === now ? 'healing… ' : 'press ' + (i + 1) + ' · '}${CUES[id][1]}</span></li>`;
    }).join('');
    if (!now) html += '<li class="now"><span class="n">★</span><span class="t">All healed</span><kbd>P</kbd><span class="cue">Open the postmortem, then Nexus section</span></li>';
    $('demo-list').innerHTML = html;
  }
  ['snapshot', 'incident.open', 'incident.resolved', 'incident.failed', 'reset', 'attack.start'].forEach(t => LZ.on(t, renderDemo));
})();

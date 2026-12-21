'use strict';
// Rolling 10s request statistics + process vitals, served at /_metrics.
const { monitorEventLoopDelay } = require('perf_hooks');

const WINDOW_MS = 10000;
const TIMER_RES_MS = 10;

function createMetrics() {
  const loop = monitorEventLoopDelay({ resolution: TIMER_RES_MS });
  loop.enable();
  let samples = []; // { t, ms, failed }
  let inflight = 0;

  const trim = (now) => {
    const cut = now - WINDOW_MS;
    let i = 0;
    while (i < samples.length && samples[i].t < cut) i++;
    if (i) samples = samples.slice(i);
  };
  const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : 0);
  const mb = (n) => Math.round((n / 1048576) * 10) / 10;

  return {
    begin() { inflight++; },
    end(ms, status) {
      inflight--;
      const now = Date.now();
      samples.push({ t: now, ms, failed: status >= 500 });
      if (samples.length > 20000) trim(now);
    },
    snapshot(extra) {
      const now = Date.now();
      trim(now);
      const sorted = samples.map((s) => s.ms).sort((a, b) => a - b);
      const failed = samples.filter((s) => s.failed).length;
      const mem = process.memoryUsage();
      // Worst delay seen since the last read (the p99 of a short window), minus the sampling timer's own resolution
      const lag = Math.max(0, loop.max / 1e6 - TIMER_RES_MS);
      loop.reset();
      return {
        t: now,
        rssMB: mb(mem.rss),
        heapUsedMB: mb(mem.heapUsed),
        eventLoopLagMs: Math.round(lag * 10) / 10,
        inflight,
        rps: Math.round((samples.length / (WINDOW_MS / 1000)) * 10) / 10,
        p50: Math.round(pct(sorted, 0.5)),
        p95: Math.round(pct(sorted, 0.95)),
        errRate: samples.length ? Math.round((failed / samples.length) * 1000) / 1000 : 0,
        ...extra,
      };
    },
    stop() { loop.disable(); },
  };
}

module.exports = { createMetrics };

'use strict';
// Red-team simulators. They only generate traffic / flip upstream state — they never talk to the
// detector or healer; Lazarus has to notice from telemetry alone.
const http = require('http');
const crypto = require('crypto');
const cfg = require('./config');
const bus = require('./bus');
const paygate = require('./paygate');
const traffic = require('./traffic');
const { httpReq, sleep, pick, rint } = require('./util');

const agent = new http.Agent({ keepAlive: true, maxSockets: 150 });
const atk = (n) => cfg.ATTACKER_NET + n;

function hit(ip, path, { timeout = 8000, cap } = {}) {
  return httpReq({ port: cfg.PORT_PROXY, path, headers: { 'x-forwarded-for': ip, 'user-agent': 'python-requests/2.31.0' }, timeout, agent, maxBody: 2048 });
}

// Generic paced loop: calls fn() `ratePerSec` times per second until stopped or `durationMs` elapsed.
function paced(def, ratePerSec, durationMs, fn, maxInflight = 80) {
  const run = { stopped: false, inflight: 0 };
  const end = Date.now() + durationMs;
  (async () => {
    let carry = 0, last = Date.now();
    while (!run.stopped && Date.now() < end) {
      await sleep(25);
      const now = Date.now(); carry += ((now - last) / 1000) * (typeof ratePerSec === 'function' ? ratePerSec() : ratePerSec); last = now;
      while (carry >= 1) {
        carry -= 1;
        if (run.inflight >= maxInflight) continue;
        run.inflight++;
        Promise.resolve(fn()).catch(() => {}).finally(() => { run.inflight--; });
      }
    }
    if (def.active && def._run === run) def.stop('elapsed');
  })();
  return run;
}

function makeAttack(meta, onStart, onStop) {
  const def = {
    ...meta, active: false, _run: null, _timers: [],
    start() {
      if (def.active) return false;
      def.active = true;
      bus.emit('attack.start', { id: meta.id, name: meta.name });
      def._run = onStart(def);
      return true;
    },
    stop(reason = 'stopped') {
      if (!def.active) return false;
      def.active = false;
      if (def._run) def._run.stopped = true;
      if (onStop) onStop(def);
      bus.emit('attack.stop', { id: meta.id, name: meta.name, reason });
      return true;
    },
  };
  return def;
}

const evilQuery = () => {
  const n = rint(25, 26); // calibrated: ~1.4-3 s of CPU per request on the target regex
  const ch = pick(['a', 'a', 'a', 'e', 'x']);
  return ch.repeat(n) + pick(['!', '!', '?', '#']);
};

const attacks = [
  makeAttack(
    { id: 'redos', name: 'Regex Bomb', blurb: 'Crafted search strings pin the CPU until the event loop stalls.', severity: 'critical', icon: '💣' },
    (def) => paced(def, () => 6 + Math.random() * 4, 25000, () => hit(atk(66), '/api/products?q=' + encodeURIComponent(evilQuery()) , { timeout: 9000 }), 60)
  ),
  makeAttack(
    { id: 'cachebomb', name: 'Cache Flood', blurb: 'Thousands of unique URLs bloat the in-process cache until memory runs out.', severity: 'high', icon: '🌊' },
    (def) => paced(def, () => 320 + Math.random() * 160, 20000, () => {
      const ip = atk(pick([21, 22, 23]));
      return hit(ip, '/api/products?q=' + pick(['shoes', 'cable', 'coffee', 'speaker']) + '&utm_session=' + crypto.randomUUID(), { timeout: 8000 });
    }, 220)
  ),
  makeAttack(
    { id: 'schemadrift', name: 'Silent Schema Drift', blurb: 'The payment provider quietly ships v2. Orders succeed — with no total.', severity: 'high', icon: '🧬' },
    (def) => {
      paygate.setMode('v2');                     // upstream change persists until reset (providers don't roll back)
      traffic.setCheckoutBoost(3.5);
      const run = { stopped: false };
      const t = setTimeout(() => { traffic.setCheckoutBoost(0); if (def.active && def._run === run) def.stop('elapsed'); }, 22000);
      def._timers.push(t);
      return run;
    },
    (def) => { traffic.setCheckoutBoost(0); def._timers.forEach(clearTimeout); def._timers = []; }
  ),
  makeAttack(
    { id: 'traversal', name: 'Path Traversal Exfil', blurb: 'Probes the receipt endpoint with ../ sequences to read server secrets.', severity: 'critical', icon: '🗝️' },
    (def) => {
      const probes = [
        '../../.env', '..%2f..%2f.env', '../../../../etc/passwd', '....//....//.env', '..%2f..%2f..%2fetc%2fpasswd',
        '../../package.json', '../../src/server.js', '%2e%2e/%2e%2e/.env', '../../data/../.env', '../../../.env',
      ];
      let i = 0;
      return paced(def, () => 3 + Math.random() * 2.5, 22000, () => {
        const f = probes[i++ % probes.length];
        return hit(atk(99), '/api/receipt?file=' + f, { timeout: 6000 });
      }, 20);
    }
  ),
];

const byId = new Map(attacks.map((a) => [a.id, a]));

module.exports = {
  all: attacks,
  get: (id) => byId.get(id),
  stopAll(reason = 'reset') { for (const a of attacks) a.stop(reason); },
  isAnyActive: () => attacks.some((a) => a.active),
  meta: () => attacks.map(({ id, name, blurb, severity, icon }) => ({ id, name, blurb, severity, icon })),
};

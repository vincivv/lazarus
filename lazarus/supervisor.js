'use strict';
// Process supervisor + git-backed source of truth.
//   runtime/repo        git repo whose working tree is the accepted production code
//   runtime/slots/blue  copy of the repo tree running on :7101   (blue/green)
//   runtime/slots/green copy of the repo tree running on :7102
//   runtime/candidates  throw-away copies used by the verification gate (run on :7199)
// Children run through guard.js so they die with the control plane even on SIGKILL.
const fs = require('fs');
const path = require('path');
const http = require('http');
const readline = require('readline');
const { spawn, execFileSync } = require('child_process');
const { EventEmitter } = require('events');
const cfg = require('./config');
const proxy = require('./proxy');
const { sleep, httpReq } = require('./util');

const events = new EventEmitter();
events.setMaxListeners(50);

const SLOT_DEFS = {
  blue: { name: 'blue', port: cfg.PORT_BLUE },
  green: { name: 'green', port: cfg.PORT_GREEN },
};
const slots = {};
for (const d of Object.values(SLOT_DEFS)) {
  slots[d.name] = { ...d, dir: path.join(cfg.SLOTS, d.name), proc: null, want: false, crashes: 0, startedAt: 0, status: 'stopped', pid: 0, restartTimer: null };
}
const allProcs = new Set();
const logRing = [];            // recent parsed log lines from production slots (evidence for the healer)
const LOG_RING_MAX = 1500;
let maintenance = 0;           // >0 while Lazarus itself is restarting/deploying (detector ignores probe gaps)
let activeSlot = 'blue';
let initialSha = '';

const EXCLUDE = new Set(['.git', 'node_modules']);
function copyTree(src, dest) {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(src, dest, { recursive: true, filter: (p) => !EXCLUDE.has(path.basename(p)) });
}

// ---------- git ----------
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 'Lazarus', GIT_AUTHOR_EMAIL: 'lazarus@northwind.example', GIT_COMMITTER_NAME: 'Lazarus', GIT_COMMITTER_EMAIL: 'lazarus@northwind.example', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
function git(...args) {
  return execFileSync('git', args, { cwd: cfg.REPO, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepo() {
  fs.rmSync(cfg.REPO, { recursive: true, force: true });
  fs.mkdirSync(cfg.REPO, { recursive: true });
  copyTree(cfg.TARGET, cfg.REPO);
  git('init', '-q', '-b', 'main');
  fs.appendFileSync(path.join(cfg.REPO, '.git', 'info', 'exclude'), '.env\n');   // secrets are never committed
  git('add', '-A');
  git('commit', '-q', '-m', 'Northwind Checkout v1.0.0');
  initialSha = git('rev-parse', '--short', 'HEAD');
}

function commit(message) {
  git('add', '-A');
  git('commit', '-q', '-m', message);
  return { sha: git('rev-parse', '--short', 'HEAD'), message };
}

function revertHead() {
  try {
    git('revert', '--no-edit', 'HEAD');
    const sha = git('rev-parse', '--short', 'HEAD');
    return { sha, message: git('log', '-1', '--format=%s') };
  } catch (err) {
    // fall back to a hard reset if the revert conflicts
    git('revert', '--abort');
    git('reset', '--hard', 'HEAD~1');
    return { sha: git('rev-parse', '--short', 'HEAD'), message: 'reset to previous commit' };
  }
}

function commits(limit = 30) {
  try {
    return git('log', `-${limit}`, '--format=%h%x09%ct%x09%s').split('\n').filter(Boolean).map((l) => {
      const [sha, ct, ...m] = l.split('\t');
      return { sha, message: m.join('\t'), t: Number(ct) * 1000 };
    });
  } catch (_) { return []; }
}

// ---------- processes ----------
function killProc(proc, { hard = false, graceMs = 700 } = {}) {
  return new Promise((resolve) => {
    if (!proc || proc.exitCode !== null || proc.signalCode) return resolve();
    const t = setTimeout(() => { try { proc.kill('SIGKILL'); } catch (_) { /* gone */ } }, hard ? 0 : graceMs);
    proc.once('exit', () => { clearTimeout(t); resolve(); });
    try { proc.kill(hard ? 'SIGKILL' : 'SIGTERM'); } catch (_) { clearTimeout(t); resolve(); }
  });
}

function spawnApp(dir, { port, slot }, onLine) {
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'production',
    PORT: String(port), SLOT: slot, PAYGATE_URL: `http://127.0.0.1:${cfg.PORT_PAYGATE}`,
  };
  const proc = spawn(process.execPath, [cfg.GUARD, path.join(dir, 'src', 'server.js')], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  allProcs.add(proc);
  proc.once('exit', () => allProcs.delete(proc));
  proc.on('error', () => {});
  readline.createInterface({ input: proc.stdout }).on('line', (raw) => {
    let obj;
    try { obj = JSON.parse(raw); } catch (_) { obj = { ts: new Date().toISOString(), lvl: 'info', evt: 'stdout', slot, message: raw.slice(0, 300) }; }
    onLine(obj, raw);
  });
  readline.createInterface({ input: proc.stderr }).on('line', (raw) => onLine({ ts: new Date().toISOString(), lvl: 'error', evt: 'stderr', slot, message: raw.slice(0, 400) }, raw));
  return proc;
}

async function waitHealthy(port, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const r = await httpReq({ port, path: '/healthz', timeout: 700 });
    if (r.status === 200) return true;
    await sleep(80);
  }
  return false;
}

function startSlot(name) {
  const s = slots[name];
  if (s.proc && s.proc.exitCode === null) return waitHealthy(s.port);
  s.want = true;
  s.status = 'starting';
  s.startedAt = Date.now();
  s.proc = spawnApp(s.dir, { port: s.port, slot: name }, (obj, raw) => {
    logRing.push({ slot: name, obj });
    if (logRing.length > LOG_RING_MAX) logRing.splice(0, logRing.length - LOG_RING_MAX + 200);
    events.emit('log', { slot: name, obj });
  });
  s.pid = s.proc.pid;
  const proc = s.proc;
  proc.once('exit', (code, signal) => {
    if (s.proc !== proc) return;
    s.status = 'stopped';
    if (!s.want) return;
    // unexpected exit: crash signal + restart with exponential backoff
    const uptime = Date.now() - s.startedAt;
    s.crashes = uptime > 15000 ? 1 : s.crashes + 1;
    events.emit('crash', { slot: name, code, signal, crashes: s.crashes });
    logRing.push({ slot: name, obj: { ts: new Date().toISOString(), lvl: 'error', evt: 'crash', slot: name, code, signal } });
    const delay = Math.min(5000, 250 * 2 ** (s.crashes - 1));
    clearTimeout(s.restartTimer);
    s.restartTimer = setTimeout(() => { if (s.want) startSlot(name); }, delay);
  });
  return waitHealthy(s.port).then((ok) => { if (ok && s.proc === proc) { s.status = 'up'; } return ok; });
}

async function stopSlot(name, opts = {}) {
  const s = slots[name];
  s.want = false;
  clearTimeout(s.restartTimer);
  const p = s.proc;
  s.proc = null;
  s.status = 'stopped';
  await killProc(p, opts);
}

async function restartSlot(name, { hard = false } = {}) {
  maintenance++;
  try {
    await stopSlot(name, { hard });
    const ok = await startSlot(name);
    return ok;
  } finally { setTimeout(() => { maintenance = Math.max(0, maintenance - 1); }, 1500); }
}

// ---------- candidate (verification sandbox) ----------
async function startCandidate(dir, onLine) {
  const proc = spawnApp(dir, { port: cfg.PORT_CANDIDATE, slot: 'candidate' }, onLine || (() => {}));
  const handle = { proc, port: cfg.PORT_CANDIDATE, kill: () => killProc(proc, { hard: true }) };
  handle.healthy = await waitHealthy(cfg.PORT_CANDIDATE, 6000);
  return handle;
}

// ---------- blue/green ----------
const otherSlot = (n) => (n === 'blue' ? 'green' : 'blue');

// Sync the accepted source tree into the inactive slot, boot it, flip traffic. Old slot stays warm.
async function deployFromRepo() {
  const from = activeSlot, to = otherSlot(from);
  maintenance++;
  try {
    await stopSlot(to, { hard: true });
    copyTree(cfg.REPO, slots[to].dir);
    const ok = await startSlot(to);
    if (!ok) { await stopSlot(to, { hard: true }); throw new Error(`slot ${to} failed to become healthy`); }
    activeSlot = to;
    proxy.setActive(to, slots[to].port);
    return { from, to };
  } finally { setTimeout(() => { maintenance = Math.max(0, maintenance - 1); }, 1500); }
}

// Flip back to the previous (still warm) slot. Ensures it is alive first.
async function flipBack(prev) {
  maintenance++;
  try {
    const p = slots[prev];
    if (!p.proc || p.proc.exitCode !== null) { await startSlot(prev); }
    else if (!(await waitHealthy(p.port, 1500))) { await restartSlot(prev, { hard: true }); }
    const bad = activeSlot;
    activeSlot = prev;
    proxy.setActive(prev, p.port);
    await stopSlot(bad, { hard: true });
    return { from: bad, to: prev };
  } finally { setTimeout(() => { maintenance = Math.max(0, maintenance - 1); }, 1500); }
}

// Rewrite the leaked secret in repo + both slot dirs; caller restarts the active slot.
function rotateSecret() {
  const rand = require('crypto').randomBytes(10).toString('hex');
  const value = `nw_live_sk_r0t4t3d_${rand}`;
  let n = 0;
  for (const dir of [cfg.REPO, slots.blue.dir, slots.green.dir]) {
    const f = path.join(dir, '.env');
    try {
      const text = fs.readFileSync(f, 'utf8');
      fs.writeFileSync(f, text.replace(/^NW_SESSION_SECRET=.*$/m, `NW_SESSION_SECRET=${value}`));
      n++;
    } catch (_) { /* slot may not exist yet */ }
  }
  return { rotated: n, hint: value.slice(0, 18) + '…' };
}

// ---------- lifecycle ----------
async function boot() {
  fs.mkdirSync(cfg.RUNTIME, { recursive: true });
  initRepo();
  fs.rmSync(cfg.CANDIDATES, { recursive: true, force: true });
  fs.mkdirSync(cfg.CANDIDATES, { recursive: true });
  fs.mkdirSync(cfg.SLOTS, { recursive: true });
  copyTree(cfg.REPO, slots.blue.dir);
  copyTree(cfg.REPO, slots.green.dir);
  activeSlot = 'blue';
  proxy.setActive('blue', slots.blue.port);
  const ok = await startSlot('blue');
  if (!ok) throw new Error('blue slot failed to start; run: PORT=7101 node target/src/server.js');
  // green stays cold until the first deploy (inactive slot is rebuilt from the repo then)
}

// Restore the pristine vulnerable baseline (used by POST /api/reset).
async function resetBaseline() {
  maintenance++;
  try {
    await stopSlot('blue', { hard: true });
    await stopSlot('green', { hard: true });
    initRepo();
    fs.rmSync(cfg.CANDIDATES, { recursive: true, force: true });
    fs.mkdirSync(cfg.CANDIDATES, { recursive: true });
    copyTree(cfg.REPO, slots.blue.dir);
    copyTree(cfg.REPO, slots.green.dir);
    slots.blue.crashes = slots.green.crashes = 0;
    activeSlot = 'blue';
    proxy.setActive('blue', slots.blue.port);
    logRing.length = 0;
    const ok = await startSlot('blue');
    if (!ok) throw new Error('blue failed to restart after reset');
  } finally { setTimeout(() => { maintenance = Math.max(0, maintenance - 1); }, 1500); }
}

async function shutdown() {
  for (const s of Object.values(slots)) { s.want = false; clearTimeout(s.restartTimer); }
  await Promise.all([...allProcs].map((p) => killProc(p, { hard: true })));
}

function killAllSync() {
  for (const p of allProcs) { try { p.kill('SIGKILL'); } catch (_) { /* gone */ } }
}
process.on('exit', killAllSync);

// Source files shown to the LLM: every .js file under src/ of the accepted tree.
function readSources(dir = cfg.REPO) {
  const out = [];
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory()) walk(path.join(d, e.name), rel + e.name + '/');
      else if (e.name.endsWith('.js')) out.push({ file: rel + e.name, content: fs.readFileSync(path.join(d, e.name), 'utf8') });
    }
  };
  walk(path.join(dir, 'src'), 'src/');
  return out;
}

module.exports = {
  events, slots, boot, resetBaseline, shutdown, startSlot, stopSlot, restartSlot, startCandidate, deployFromRepo, flipBack, rotateSecret,
  commit, revertHead, commits, git, copyTree, readSources, waitHealthy, killProc,
  activeSlot: () => activeSlot,
  activePort: () => slots[activeSlot].port,
  otherSlot, logs: () => logRing, isMaintenance: () => maintenance > 0, initialSha: () => initialSha,
};

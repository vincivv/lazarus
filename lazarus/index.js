#!/usr/bin/env node
'use strict';
// LAZARUS control plane entry point:  node lazarus/index.js
const cfg = require('./config');
const bus = require('./bus');
const proxy = require('./proxy');
const paygate = require('./paygate');
const sup = require('./supervisor');
const traffic = require('./traffic');
const detector = require('./detector');
const healer = require('./healer');
const api = require('./api');
const llm = require('./llm');
const fs = require('fs');
const path = require('path');

let apiServer = null;
let shuttingDown = false;

async function shutdown(code = 0, why = '') {
  if (shuttingDown) return;
  shuttingDown = true;
  if (why) console.log(`\n[lazarus] ${why}`);
  const force = setTimeout(() => { sup.shutdown().finally(() => process.exit(code)); }, 3000);
  force.unref();
  try { traffic.stop(); detector.stop(); require('./attacks').stopAll('shutdown'); api.closeClients(); } catch (_) { /* ignore */ }
  await sup.shutdown();
  try { await Promise.race([proxy.stop(), new Promise((r) => setTimeout(r, 400))]); await paygate.stop(); if (apiServer) { apiServer.closeAllConnections && apiServer.closeAllConnections(); apiServer.close(); } } catch (_) { /* ignore */ }
  process.exit(code);
}

function portError(err, port, what) {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`\n[lazarus] ERROR: port ${port} (${what}) is already in use. Is another Lazarus running?\n  Find it with: lsof -i :${port}${port === 7000 && process.platform === 'darwin' ? '\n  macOS note: the AirPlay Receiver owns port 7000 on recent macOS. Turn it off in\n  System Settings > General > AirDrop & Handoff > AirPlay Receiver, or run with LAZARUS_PORT=7010.' : ''}\n`);
  } else console.error(`[lazarus] failed to start ${what}:`, err && err.message);
  return shutdown(1);
}

// Recorded fixtures must still apply to the current target/ source; warn loudly if they drifted.
function checkRecorded() {
  const patcher = require('./patcher');
  const files = sup.readSources(cfg.REPO);
  const bad = [];
  for (const cat of ['latency', 'memory', 'data', 'security']) {
    const rec = llm.loadRecorded(cat);
    if (!rec) { bad.push(`${cat}: missing fixture`); continue; }
    const last = rec.attempts[rec.attempts.length - 1].response;
    const v = patcher.validate(last);
    if (!v.ok) { bad.push(`${cat}: ${v.error}`); continue; }
    for (const e of v.edits) {
      const f = files.find((x) => x.file === e.file);
      if (!f) { bad.push(`${cat}: ${e.file} missing`); continue; }
      const n = f.content.split(patcher.norm(e.find)).length - 1;
      if (n !== 1) bad.push(`${cat}: edit for ${e.file} matches ${n}x`);
    }
  }
  return bad;
}

async function main() {
  console.log('LAZARUS - autonomous on-call engineer');
  if (!fs.existsSync(path.join(cfg.TARGET, 'src', 'server.js'))) { console.error('[lazarus] target/src/server.js not found'); process.exit(1); }
  try { await paygate.start(); } catch (e) { return portError(e, cfg.PORT_PAYGATE, 'PayGate mock'); }
  try { await sup.boot(); } catch (e) { return portError(e, cfg.PORT_BLUE, 'blue slot: ' + e.message); }
  try { await proxy.start(); } catch (e) { return portError(e, cfg.PORT_PROXY, 'front door proxy'); }
  try { apiServer = await api.start(); } catch (e) { return portError(e, cfg.PORT_API, 'API + web UI'); }
  detector.start((trig) => healer.onTrigger(trig));
  traffic.start();
  const stale = checkRecorded();
  if (stale.length) console.warn('[lazarus] WARNING: recorded fixtures out of sync with target/ -> ' + stale.join('; '));
  console.log(`  mode        ${healer.getMode().toUpperCase()}${healer.getMode() === 'live' ? ` (model ${cfg.LLM_MODEL} via ${cfg.LLM_BASE_URL})` : ' (no FIREWORKS_API_KEY - replaying recorded model outputs)'}`);
  console.log(`  war room    http://localhost:${cfg.PORT_API}/`);
  console.log(`  shop (prod) http://localhost:${cfg.PORT_PROXY}/   slots blue:${cfg.PORT_BLUE} green:${cfg.PORT_GREEN}  paygate:${cfg.PORT_PAYGATE}`);
  bus.emit('snapshot', healer.snapshot());
}

process.on('SIGINT', () => shutdown(0, 'SIGINT - shutting down'));
process.on('SIGTERM', () => shutdown(0, 'SIGTERM - shutting down'));
process.on('uncaughtException', (err) => { console.error('[lazarus] uncaught', err); });
process.on('unhandledRejection', (err) => { console.error('[lazarus] unhandled rejection', err); });
main().catch((err) => { console.error('[lazarus] fatal', err); shutdown(1); });

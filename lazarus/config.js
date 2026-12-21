'use strict';
// Central configuration: tiny .env loader, ports, paths and tunables. No dependencies.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function loadEnvFile(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (_) { return; }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = val; // real env wins over .env
  }
}
loadEnvFile(path.join(ROOT, '.env'));

const env = process.env;
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && v !== undefined && v !== '' ? n : d; };

const config = {
  ROOT,
  TARGET: path.join(ROOT, 'target'),
  WEB: path.join(ROOT, 'web'),
  RUNTIME: path.join(ROOT, 'runtime'),
  REPO: path.join(ROOT, 'runtime', 'repo'),
  SLOTS: path.join(ROOT, 'runtime', 'slots'),
  CANDIDATES: path.join(ROOT, 'runtime', 'candidates'),
  RECORDED: path.join(__dirname, 'recorded'),
  GUARD: path.join(__dirname, 'guard.js'),

  PORT_API: num(env.LAZARUS_PORT, 7010),
  PORT_PROXY: num(env.LAZARUS_PROXY_PORT, 7001),
  PORT_BLUE: 7101,
  PORT_GREEN: 7102,
  PORT_CANDIDATE: 7199,
  PORT_PAYGATE: 7300,

  // LLM
  FIREWORKS_API_KEY: env.FIREWORKS_API_KEY || '',
  LLM_BASE_URL: (env.LLM_BASE_URL || 'https://api.fireworks.ai/inference/v1').replace(/\/+$/, ''),
  LLM_MODEL: env.LLM_MODEL || 'auto',
  LLM_MODEL_ESCALATE: env.LLM_MODEL_ESCALATE || env.LLM_MODEL || 'auto',
  MODE: env.LAZARUS_MODE === 'live' || env.LAZARUS_MODE === 'recorded' ? env.LAZARUS_MODE : (env.FIREWORKS_API_KEY ? 'live' : 'recorded'),

  // Tunables
  PACE: num(env.LAZARUS_PACE, 1),               // recorded-mode time multiplier (<1 = faster)
  WATCH_MS: num(env.LAZARUS_WATCH_MS, 6000),
  COOLDOWN_MS: num(env.LAZARUS_COOLDOWN_MS, 8000),
  TRAFFIC_RPS: num(env.LAZARUS_TRAFFIC_RPS, 16),
  TEST_HOOKS: env.LAZARUS_TEST_HOOKS === '1',
  MAX_ATTEMPTS: 3,

  CANARY: 'nw_live_sk_',                         // honeytoken prefix; used to recognise leaked secrets in responses
  CUSTOMER_NET: '198.51.100.',
  ATTACKER_NET: '203.0.113.',
};

module.exports = config;

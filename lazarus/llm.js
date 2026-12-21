'use strict';
// LLM access: OpenAI-compatible streaming client (Fireworks Nexus Auto) + recorded-response replay.
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const { sleep } = require('./util');

const estimateTokens = (s) => Math.max(1, Math.round(String(s).length / 3.8));

// ---------- live streaming ----------
// onDelta(text, kind) with kind 'content' | 'reasoning'.
async function streamOnce({ model, messages, onDelta, signal, firstByteTimeoutMs = 45000, idleTimeoutMs = 30000 }) {
  const t0 = Date.now();
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  if (signal) { if (signal.aborted) throw Object.assign(new Error('aborted'), { aborted: true }); signal.addEventListener('abort', onAbort, { once: true }); }
  let idle = setTimeout(() => ctl.abort(new Error('LLM stream timed out waiting for first byte')), firstByteTimeoutMs);
  const poke = () => { clearTimeout(idle); idle = setTimeout(() => ctl.abort(new Error('LLM stream stalled')), idleTimeoutMs); };
  try {
    const res = await fetch(`${cfg.LLM_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', authorization: `Bearer ${cfg.FIREWORKS_API_KEY}` },
      body: JSON.stringify({ model, messages, stream: true, stream_options: { include_usage: true }, temperature: 0.2, max_tokens: 24000 }),
      signal: ctl.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const err = new Error(`LLM HTTP ${res.status}: ${body.slice(0, 300)}`);
      err.status = res.status; err.retryAfter = Number(res.headers.get('retry-after')) || 0;
      throw err;
    }
    poke();
    const dec = new TextDecoder();
    let buf = '', text = '', reasoning = '', served = '', usage = null, firstTokenAt = 0, chunks = 0;
    const handleLine = (line) => {
      line = line.trim();
      if (!line || line.startsWith(':') || !line.startsWith('data:')) return;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return;
      let j;
      try { j = JSON.parse(data); } catch (_) { return; }
      if (j.error) throw new Error('LLM stream error: ' + (j.error.message || JSON.stringify(j.error)).slice(0, 300));
      if (j.model) served = j.model;
      if (j.usage) usage = j.usage;
      const d = j.choices && j.choices[0] && j.choices[0].delta;
      if (!d) return;
      const rc = d.reasoning_content || d.reasoning;
      if (rc) { if (!firstTokenAt) firstTokenAt = Date.now(); reasoning += rc; chunks++; onDelta(rc, 'reasoning'); }
      if (d.content) { if (!firstTokenAt) firstTokenAt = Date.now(); text += d.content; chunks++; onDelta(d.content, 'content'); }
    };
    for await (const chunk of res.body) {
      poke();
      buf += dec.decode(chunk, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) { handleLine(buf.slice(0, nl)); buf = buf.slice(nl + 1); }
    }
    buf += dec.decode();
    if (buf.trim()) handleLine(buf);
    const ms = Date.now() - t0;
    const tokensOut = usage && usage.completion_tokens ? usage.completion_tokens : estimateTokens(text + reasoning);
    const genMs = Math.max(1, Date.now() - (firstTokenAt || t0));
    return {
      text, reasoning, modelServed: served || model, ms, ttftMs: firstTokenAt ? firstTokenAt - t0 : ms,
      tokensIn: usage && usage.prompt_tokens ? usage.prompt_tokens : estimateTokens(messages.map((m) => m.content).join('')),
      tokensOut, tps: Math.round((tokensOut / (genMs / 1000)) * 10) / 10, usageReported: !!usage, chunks,
    };
  } catch (err) {
    if (signal && signal.aborted) throw Object.assign(new Error('aborted'), { aborted: true });
    if (ctl.signal.aborted && ctl.signal.reason instanceof Error) throw ctl.signal.reason;
    throw err;
  } finally { clearTimeout(idle); if (signal) signal.removeEventListener('abort', onAbort); }
}

// Retries transport errors / 429 / 5xx (not 4xx auth) with backoff. Only retries if no content was delivered yet.
async function streamCompletion(opts, { retries = 2 } = {}) {
  let attempt = 0, delivered = false;
  const onDelta = (t, k) => { delivered = true; opts.onDelta(t, k); };
  for (;;) {
    try { return await streamOnce({ ...opts, onDelta }); }
    catch (err) {
      if (err.aborted) throw err;
      const retriable = !err.status || err.status === 429 || err.status >= 500 || err.status === 408;
      if (!retriable || attempt >= retries || delivered) throw err;
      attempt++;
      await sleep(Math.max(err.retryAfter * 1000 || 0, 700 * 2 ** (attempt - 1)));
    }
  }
}

// ---------- tolerant response parsing ----------
function balancedObjects(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue;
    let depth = 0, inStr = false, esc = false;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}') { depth--; if (depth === 0) { out.push([i, j + 1]); i = j; break; } }
    }
  }
  return out;
}

function tryParse(s) {
  try { return JSON.parse(s); } catch (_) { /* repair below */ }
  const repaired = s.replace(/,\s*([}\]])/g, '$1').replace(/^\uFEFF/, '');
  try { return JSON.parse(repaired); } catch (_) { return null; }
}

// Returns { analysis, obj, error }. Handles ```json fences, bare JSON, trailing text, trailing commas.
function parseResponse(raw) {
  const text = String(raw || '').replace(/<think>[\s\S]*?<\/think>/gi, '');
  const candidates = [];
  const fenceRe = /```(?:json|JSON)?\s*\n([\s\S]*?)```/g;
  let m;
  while ((m = fenceRe.exec(text))) candidates.push({ body: m[1].trim(), index: m.index });
  // unterminated final fence (model cut off the closing ```)
  const open = text.lastIndexOf('```');
  if (open !== -1 && !candidates.some((c) => c.index === open)) {
    const nl = text.indexOf('\n', open);
    if (nl !== -1) candidates.push({ body: text.slice(nl + 1).trim(), index: open });
  }
  for (const [s, e] of balancedObjects(text).reverse()) candidates.push({ body: text.slice(s, e), index: s });
  for (const c of candidates.reverse()) {
    const parts = c.body.startsWith('{') ? [c.body] : [];
    for (const [s, e] of balancedObjects(c.body)) parts.push(c.body.slice(s, e));
    for (const p of parts) {
      const obj = tryParse(p);
      if (obj && typeof obj === 'object' && Array.isArray(obj.edits)) {
        return { obj, analysis: text.slice(0, c.index).replace(/```(json)?\s*$/i, '').trim() };
      }
    }
  }
  return { obj: null, analysis: text.trim(), error: 'no JSON object with an "edits" array found in the response' };
}

// ---------- recorded replay ----------
const recordedCache = new Map();
function loadRecorded(category) {
  if (recordedCache.has(category)) return recordedCache.get(category);
  let rec = null;
  try { rec = JSON.parse(fs.readFileSync(path.join(cfg.RECORDED, `${category}.json`), 'utf8')); } catch (_) { rec = null; }
  recordedCache.set(category, rec);
  return rec;
}

function recordedText(att) {
  return `${att.analysis.trim()}\n\n\`\`\`json\n${JSON.stringify(att.response, null, 2)}\n\`\`\`\n`;
}

// Replays attempt `idx` (clamped) with token-by-token pacing. Resolves like a live completion.
async function replayRecorded(category, idx, onDelta, signal, messages) {
  const rec = loadRecorded(category);
  if (!rec || !Array.isArray(rec.attempts) || !rec.attempts.length) throw new Error(`no recorded response for category "${category}"`);
  const att = rec.attempts[Math.min(idx, rec.attempts.length - 1)];
  const text = recordedText(att);
  const tokens = text.match(/\s+|[A-Za-z0-9_]{1,5}|[^\sA-Za-z0-9_]/g) || [text];
  const tpsTarget = att.tps || 380;
  const ttft = Math.round((att.ttftMs || 550) * cfg.PACE);
  const t0 = Date.now();
  await sleep(ttft);
  const tFirst = Date.now();
  const step = 30; // ms per emitted chunk
  let i = 0;
  while (i < tokens.length) {
    if (signal && signal.aborted) throw Object.assign(new Error('aborted'), { aborted: true });
    const n = Math.max(1, Math.round((tpsTarget / cfg.PACE) * (step / 1000)));
    onDelta(tokens.slice(i, i + n).join(''), 'content');
    i += n;
    await sleep(step);
  }
  const tokensOut = estimateTokens(text);
  const genMs = Math.max(1, Date.now() - tFirst);
  return {
    text, reasoning: '', modelServed: att.modelServed || 'nexus-auto (recorded replay)', ms: Date.now() - t0, ttftMs: ttft,
    tokensIn: messages ? estimateTokens(messages.map((m) => m.content).join('')) : 7800, tokensOut, tps: Math.round((tokensOut / (genMs / 1000)) * 10) / 10, usageReported: false, recorded: true,
  };
}

module.exports = { streamCompletion, parseResponse, replayRecorded, loadRecorded, recordedText, estimateTokens };

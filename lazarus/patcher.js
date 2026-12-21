'use strict';
// Strict validation + application of LLM-proposed edits, unified diff generation, syntax checks.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const SRC_FILE = /^src\/[A-Za-z0-9_./-]+\.js$/;
const TEST_FILE = /^test\/regression-[A-Za-z0-9_.-]+\.test\.js$/;
const MAX_EDITS = 10;
const MAX_TEST_BYTES = 24 * 1024;

const norm = (s) => String(s).replace(/\r\n/g, '\n');
const count = (hay, needle) => { let n = 0, i = 0; while ((i = hay.indexOf(needle, i)) !== -1) { n++; i += needle.length; } return n; };

// Returns { ok, error, edits, test } ; never throws.
function validate(obj) {
  try {
    if (!obj || typeof obj !== 'object') return { ok: false, error: 'response JSON is not an object' };
    if (!Array.isArray(obj.edits) || !obj.edits.length) return { ok: false, error: '"edits" must be a non-empty array' };
    if (obj.edits.length > MAX_EDITS) return { ok: false, error: `too many edits (${obj.edits.length} > ${MAX_EDITS})` };
    const edits = [];
    for (const [i, e] of obj.edits.entries()) {
      if (!e || typeof e.file !== 'string' || typeof e.find !== 'string' || typeof e.replace !== 'string') return { ok: false, error: `edit #${i + 1}: needs string fields file/find/replace` };
      const file = path.posix.normalize(e.file.replace(/^\.?\//, '').replace(/^target\//, ''));
      if (file.includes('..') || path.isAbsolute(file) || !SRC_FILE.test(file)) return { ok: false, error: `edit #${i + 1}: path "${e.file}" must be a .js file inside src/` };
      if (!e.find.length) return { ok: false, error: `edit #${i + 1}: "find" is empty` };
      edits.push({ file, find: e.find, replace: e.replace });
    }
    let test = null;
    const rt = obj.regression_test;
    if (rt) {
      if (typeof rt.file !== 'string' || typeof rt.content !== 'string') return { ok: false, error: 'regression_test needs string fields file/content' };
      const file = path.posix.normalize(rt.file.replace(/^\.?\//, ''));
      if (!TEST_FILE.test(file)) return { ok: false, error: `regression_test.file must match test/regression-<name>.test.js (got "${rt.file}")` };
      if (Buffer.byteLength(rt.content) > MAX_TEST_BYTES) return { ok: false, error: 'regression_test too large' };
      if (!/node:test|require\(['"]test['"]\)/.test(rt.content)) return { ok: false, error: 'regression_test must use node:test' };
      test = { file, content: rt.content.endsWith('\n') ? rt.content : rt.content + '\n' };
    } else return { ok: false, error: 'missing "regression_test"' };
    return { ok: true, edits, test };
  } catch (err) { return { ok: false, error: 'validation crashed: ' + err.message }; }
}

// Locate `find` in `text`: exact first, then tolerant of trailing whitespace / CRLF differences.
function locate(text, find) {
  const n = count(text, find);
  if (n === 1) return { start: text.indexOf(find), len: find.length };
  if (n > 1) return { error: `"find" text occurs ${n} times (must be unique)` };
  const lines = find.replace(/^\n+|\n+$/g, '').split('\n').map((l) => l.replace(/\s+$/, ''));
  if (lines.length) {
    const tl = text.split('\n');
    const hits = [];
    for (let i = 0; i + lines.length <= tl.length; i++) {
      let ok = true;
      for (let j = 0; j < lines.length; j++) if (tl[i + j].replace(/\s+$/, '') !== lines[j]) { ok = false; break; }
      if (ok) hits.push(i);
    }
    if (hits.length === 1) {
      const start = tl.slice(0, hits[0]).reduce((a, l) => a + l.length + 1, 0);
      let len = tl.slice(hits[0], hits[0] + lines.length).reduce((a, l) => a + l.length + 1, 0) - 1;
      // `lines` drops the newline that ends `find`; consume it here so the replacement does not add a blank line.
      if (find.endsWith('\n') && text[start + len] === '\n') len++;
      return { start, len };
    }
    if (hits.length > 1) return { error: `"find" text occurs ${hits.length} times ignoring whitespace (must be unique)` };
  }
  return { error: '"find" text not found in file (must match the current source exactly)' };
}

// Apply validated edits into `dir` (a candidate copy). Returns { ok, error, files:[{file,diff,before,after}] }.
function apply(dir, edits, test) {
  const touched = new Map();
  try {
    for (const [i, e] of edits.entries()) {
      const abs = path.join(dir, e.file);
      if (!abs.startsWith(dir + path.sep) || !fs.existsSync(abs)) return { ok: false, error: `edit #${i + 1}: ${e.file} does not exist` };
      if (!touched.has(e.file)) touched.set(e.file, { before: norm(fs.readFileSync(abs, 'utf8')), after: null });
      const rec = touched.get(e.file);
      const cur = rec.after === null ? rec.before : rec.after;
      const loc = locate(cur, norm(e.find));
      if (loc.error) return { ok: false, error: `edit #${i + 1} (${e.file}): ${loc.error}` };
      rec.after = cur.slice(0, loc.start) + norm(e.replace) + cur.slice(loc.start + loc.len);
    }
    const files = [];
    for (const [file, rec] of touched) {
      if (rec.after === rec.before) return { ok: false, error: `edits to ${file} change nothing` };
      fs.writeFileSync(path.join(dir, file), rec.after);
      files.push({ file, before: rec.before, after: rec.after, diff: unifiedDiff(rec.before, rec.after, file) });
    }
    if (test) {
      const tp = path.join(dir, test.file);
      fs.mkdirSync(path.dirname(tp), { recursive: true });
      fs.writeFileSync(tp, test.content);
    }
    for (const f of files) {
      const r = spawnSync(process.execPath, ['--check', path.join(dir, f.file)], { encoding: 'utf8' });
      if (r.status !== 0) return { ok: false, error: `syntax error in ${f.file}: ${(r.stderr || '').split('\n').find((l) => /Error/.test(l)) || 'invalid JavaScript'}` };
    }
    if (test) {
      const r = spawnSync(process.execPath, ['--check', path.join(dir, test.file)], { encoding: 'utf8' });
      if (r.status !== 0) return { ok: false, error: `syntax error in ${test.file}: ${(r.stderr || '').split('\n').find((l) => /Error/.test(l)) || 'invalid JavaScript'}` };
    }
    return { ok: true, files };
  } catch (err) { return { ok: false, error: 'apply crashed: ' + err.message }; }
}

// Standard unified diff (LCS based, 3 lines of context).
function unifiedDiff(a, b, file) {
  const A = a.split('\n'), B = b.split('\n');
  const n = A.length, m = B.length;
  // trim common prefix/suffix to keep the DP small
  let pre = 0; while (pre < n && pre < m && A[pre] === B[pre]) pre++;
  let suf = 0; while (suf < n - pre && suf < m - pre && A[n - 1 - suf] === B[m - 1 - suf]) suf++;
  const a2 = A.slice(pre, n - suf), b2 = B.slice(pre, m - suf);
  const N = a2.length, M = b2.length;
  const dp = Array.from({ length: N + 1 }, () => new Uint16Array(M + 1));
  for (let i = N - 1; i >= 0; i--) for (let j = M - 1; j >= 0; j--) dp[i][j] = a2[i] === b2[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ops = [];
  for (let i = 0; i < pre; i++) ops.push([' ', A[i]]);
  let i = 0, j = 0;
  while (i < N && j < M) {
    if (a2[i] === b2[j]) { ops.push([' ', a2[i]]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push(['-', a2[i++]]); }
    else { ops.push(['+', b2[j++]]); }
  }
  while (i < N) ops.push(['-', a2[i++]]);
  while (j < M) ops.push(['+', b2[j++]]);
  for (let k = n - suf; k < n; k++) ops.push([' ', A[k]]);

  const CTX = 3;
  const out = [`--- a/${file}`, `+++ b/${file}`];
  let idx = 0;
  const changed = ops.map((o) => o[0] !== ' ');
  while (idx < ops.length) {
    while (idx < ops.length && !changed[idx]) idx++;
    if (idx >= ops.length) break;
    let start = Math.max(0, idx - CTX);
    let end = idx, lastChange = idx;
    while (end < ops.length && end - lastChange <= CTX * 2) { if (changed[end]) lastChange = end; end++; }
    end = Math.min(ops.length, lastChange + CTX + 1);
    let aLine = 1, bLine = 1;
    for (let k = 0; k < start; k++) { if (ops[k][0] !== '+') aLine++; if (ops[k][0] !== '-') bLine++; }
    let aCnt = 0, bCnt = 0;
    const body = [];
    for (let k = start; k < end; k++) {
      const [t, l] = ops[k];
      if (t !== '+') aCnt++; if (t !== '-') bCnt++;
      body.push(t + l);
    }
    out.push(`@@ -${aLine},${aCnt} +${bLine},${bCnt} @@`, ...body);
    idx = end;
  }
  return out.join('\n');
}

module.exports = { validate, apply, unifiedDiff, norm };

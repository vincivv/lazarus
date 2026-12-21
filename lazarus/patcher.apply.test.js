'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { apply } = require('./patcher');

const tmpDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patcher-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const writeFile = (dir, rel, content) => {
  fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
};

test('sequential edits to one file apply in order', (t) => {
  const dir = tmpDir(t);
  writeFile(dir, 'src/a.js', 'const a = 1;\nconst b = 2;\n');
  const edits = [
    { file: 'src/a.js', find: 'const b = 2;', replace: 'const c = 3;' },
    { file: 'src/a.js', find: 'const c = 3;', replace: 'const c = 4;' }, // only exists after edit #1
  ];
  const r = apply(dir, edits, null);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.files.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, 'src/a.js'), 'utf8'), 'const a = 1;\nconst c = 4;\n');
});

test('CRLF source: edit applies and output is LF-normalized', (t) => {
  const dir = tmpDir(t);
  writeFile(dir, 'src/crlf.js', 'function f() {\r\n  return 1;\r\n}\r\n');
  const r = apply(dir, [{ file: 'src/crlf.js', find: '  return 1;', replace: '  return 2;' }], null);
  assert.equal(r.ok, true, r.error);
  assert.equal(fs.readFileSync(path.join(dir, 'src/crlf.js'), 'utf8'), 'function f() {\n  return 2;\n}\n');
  assert.equal(r.files[0].before, 'function f() {\n  return 1;\n}\n');
});

test('replacement containing $& and $1 is inserted literally', (t) => {
  const dir = tmpDir(t);
  writeFile(dir, 'src/dollar.js', 'let x = 1;\n');
  const r = apply(dir, [{ file: 'src/dollar.js', find: 'let x = 1;', replace: 'let x = "$& $1";' }], null);
  assert.equal(r.ok, true, r.error);
  assert.equal(fs.readFileSync(path.join(dir, 'src/dollar.js'), 'utf8'), 'let x = "$& $1";\n');
});

test('whitespace-tolerant locate matches find with trailing spaces', (t) => {
  const dir = tmpDir(t);
  writeFile(dir, 'src/ws.js', 'function f() {\n  return 1;\n}\n');
  const r = apply(
    dir,
    [{ file: 'src/ws.js', find: 'function f() {\n  return 1;   \n}\n', replace: 'function g() {\n  return 2;\n}\n' }],
    null
  );
  assert.equal(r.ok, true, r.error);
  assert.equal(fs.readFileSync(path.join(dir, 'src/ws.js'), 'utf8'), 'function g() {\n  return 2;\n}\n');
});

test('ambiguous find fails without modifying the file', (t) => {
  const dir = tmpDir(t);
  writeFile(dir, 'src/dup.js', 'a\na\n');
  const r = apply(dir, [{ file: 'src/dup.js', find: 'a', replace: 'b' }], null);
  assert.equal(r.ok, false);
  assert.match(r.error, /occurs 2 times/);
  assert.equal(fs.readFileSync(path.join(dir, 'src/dup.js'), 'utf8'), 'a\na\n');
});

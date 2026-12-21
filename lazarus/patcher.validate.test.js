'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { validate, apply } = require('./patcher');

const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'patcher-'));

test('validate rejects path escapes: ../, absolute, and outside src/', () => {
  const dir = tmpdir();
  try {
    const bad = ['../outside.js', '/etc/evil.js', 'src/../evil.js', 'target/../../etc/evil.js', 'lib/helper.js', 'src/nope.txt'];
    for (const file of bad) {
      const r = validate({ edits: [{ file, find: 'a', replace: 'b' }] });
      assert.equal(r.ok, false, `expected rejection for ${file}`);
      assert.match(r.error, /path|src\//, `error should mention path for ${file}: ${r.error}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validate accepts a well-formed edit and regression test', () => {
  const r = validate({
    edits: [{ file: 'src/app.js', find: 'a', replace: 'b' }],
    regression_test: { file: 'test/regression-fix.test.js', content: "require('node:test');" },
  });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.edits, [{ file: 'src/app.js', find: 'a', replace: 'b' }]);
  assert.equal(r.test.file, 'test/regression-fix.test.js');
  assert.ok(r.test.content.endsWith('\n'));
});

test('apply rejects a find string that is not present in the file', () => {
  const dir = tmpdir();
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'const x = 1;\n');
    const r = apply(dir, [{ file: 'src/app.js', find: 'not-in-file', replace: 'y' }], null);
    assert.equal(r.ok, false);
    assert.match(r.error, /not found/);
    assert.equal(fs.readFileSync(path.join(dir, 'src', 'app.js'), 'utf8'), 'const x = 1;\n', 'file must be untouched');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('apply rejects a find string that occurs more than once', () => {
  const dir = tmpdir();
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'dup();\ndup();\n');
    const r = apply(dir, [{ file: 'src/app.js', find: 'dup();', replace: 'one();' }], null);
    assert.equal(r.ok, false);
    assert.match(r.error, /occurs 2 times|must be unique/);
    assert.equal(fs.readFileSync(path.join(dir, 'src', 'app.js'), 'utf8'), 'dup();\ndup();\n', 'file must be untouched');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('apply performs a valid edit and writes the regression test', () => {
  const dir = tmpdir();
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'function f() {\n  return 1;\n}\nmodule.exports = f;\n');
    const v = validate({
      edits: [{ file: 'src/app.js', find: '  return 1;', replace: '  return 2;' }],
      regression_test: { file: 'test/regression-fix.test.js', content: "require('node:test');\nrequire('../src/app');" },
    });
    assert.equal(v.ok, true, v.error);
    const r = apply(dir, v.edits, v.test);
    assert.equal(r.ok, true, r.error);
    const after = fs.readFileSync(path.join(dir, 'src', 'app.js'), 'utf8');
    assert.ok(after.includes('return 2;') && !after.includes('return 1;'));
    assert.equal(r.files.length, 1);
    assert.match(r.files[0].diff, /-  return 1;/);
    assert.match(r.files[0].diff, /\+  return 2;/);
    assert.ok(fs.existsSync(path.join(dir, 'test', 'regression-fix.test.js')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

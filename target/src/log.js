'use strict';
// Structured logger: one JSON object per line on stdout.
let slot = process.env.SLOT || 'blue';
let quiet = false;

function configure(opts = {}) {
  if (opts.slot) slot = opts.slot;
  if ('quiet' in opts) quiet = !!opts.quiet;
}

function log(evt, fields = {}, lvl = 'info') {
  if (quiet) return;
  const line = JSON.stringify(
    { ts: new Date().toISOString(), lvl, evt, slot, ...fields },
    (k, v) => (v === undefined ? null : v)
  );
  process.stdout.write(line + '\n');
}

const error = (where, err) => log('error', { where, message: String((err && err.message) || err) }, 'error');

module.exports = { configure, log, error };

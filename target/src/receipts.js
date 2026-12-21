'use strict';
// Order receipts: plain-text files stored under data/receipts.
const fs = require('fs');
const path = require('path');
const { log } = require('./log');

function createReceipts(rootDir) {
  const dir = path.join(rootDir, 'data', 'receipts');

  // Resolves with { status, body, type } for the requested receipt file name.
  function read(file, client) {
    return new Promise((resolve) => {
      if (!file) return resolve({ status: 400, body: JSON.stringify({ error: 'file_required' }), type: 'application/json' });
      const resolved = path.join(dir, file);
      fs.readFile(resolved, 'utf8', (err, text) => {
        if (err) {
          const status = err.code === 'ENOENT' || err.code === 'EISDIR' ? 404 : 400;
          log('receipt', { file, resolved, status, bytes: 0, client });
          return resolve({ status, body: JSON.stringify({ error: status === 404 ? 'receipt_not_found' : 'bad_request' }), type: 'application/json' });
        }
        log('receipt', { file, resolved, status: 200, bytes: Buffer.byteLength(text), client });
        resolve({ status: 200, body: text, type: 'text/plain; charset=utf-8' });
      });
    });
  }

  return { read, dir };
}

module.exports = { createReceipts };

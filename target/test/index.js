'use strict';
// Lets `node --test test/` (directory form) run the whole suite in one process.
const fs = require('fs');
const path = require('path');
for (const f of fs.readdirSync(__dirname).sort()) if (f.endsWith('.test.js')) require(path.join(__dirname, f));

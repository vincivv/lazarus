'use strict';
// Child-process guard: runs a Node entry point in-process but exits as soon as the parent
// control plane disappears (IPC channel closes), so a hard-killed Lazarus never leaves orphans.
// usage: node guard.js <entry.js>
const entry = process.argv[2];
if (!entry) { console.error('guard: missing entry'); process.exit(2); }
process.on('disconnect', () => process.exit(0));
if (process.channel && process.channel.unref) process.channel.unref();
process.argv.splice(1, 2, entry);
require(entry);

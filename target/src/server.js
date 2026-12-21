'use strict';
// Process entry point: reads configuration from the environment and starts listening.
const { createApp } = require('./app');
const { log, error } = require('./log');

const port = Number(process.env.PORT) || 7101;
const slot = process.env.SLOT || 'blue';
const paygateUrl = process.env.PAYGATE_URL || 'http://127.0.0.1:7300';

const server = createApp({ slot, paygateUrl });
server.on('error', (err) => { error('listen', err); process.exit(1); });
server.listen(port, '127.0.0.1', () => log('start', { port, paygateUrl, pid: process.pid, node: process.version }));

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { log('stop', { signal: sig }); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 500).unref(); });
}
process.on('uncaughtException', (err) => { error('uncaught', err); process.exit(1); });

'use strict';
// Event bus: every UI-visible event goes through here. Keeps a replay buffer for SSE clients.
const { EventEmitter } = require('events');

const MAX_REPLAY = 300;
const emitter = new EventEmitter();
emitter.setMaxListeners(100);
let seq = 0;
let buffer = [];

function emit(type, payload = {}) {
  const evt = { id: ++seq, t: Date.now(), type, ...payload };
  // metrics + traffic are high-volume: keep them out of the replay buffer except the latest metrics.
  if (type === 'llm.delta') {
    // coalesce streamed tokens in the replay buffer so they don't evict the rest of the history
    const last = buffer[buffer.length - 1];
    if (last && last.type === 'llm.delta' && last.incidentId === evt.incidentId) buffer[buffer.length - 1] = { ...last, id: evt.id, t: evt.t, text: last.text + evt.text };
    else buffer.push(evt);
  } else if (type !== 'traffic' && type !== 'metrics') {
    buffer.push(evt);
    if (buffer.length > MAX_REPLAY) buffer = buffer.slice(-MAX_REPLAY);
  }
  try { emitter.emit('event', evt); } catch (err) { console.error('[bus] listener error', err.message); }
  return evt;
}

module.exports = {
  emit,
  on: (fn) => { emitter.on('event', fn); return () => emitter.off('event', fn); },
  replay: () => buffer.slice(),
  clear: () => { buffer = []; },
};

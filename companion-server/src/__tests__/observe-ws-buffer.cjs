'use strict';

/* eslint-disable @typescript-eslint/no-require-imports */
/* global require, process, module */

// Test-only observer. Records the high-water mark of bufferedAmount on every
// automatic pong the companion server sends. It does not change send behavior.
const Module = require('module');
const originalRequire = Module.prototype.require;

let hooked = false;
let maxBuffered = 0;
let pongCalls = 0;

Module.prototype.require = function observeWsRequire(id) {
  const exported = originalRequire.apply(this, arguments);
  if (
    !hooked &&
    id === 'ws' &&
    typeof exported === 'function' &&
    exported.prototype
  ) {
    hooked = true;
    const originalPong = exported.prototype.pong;
    exported.prototype.pong = function observedPong() {
      const result = originalPong.apply(this, arguments);
      pongCalls += 1;
      try {
        const amount = this.bufferedAmount;
        if (typeof amount === 'number' && amount > maxBuffered) {
          maxBuffered = amount;
        }
      } catch {
        // The socket can close between the write and this read.
      }
      return result;
    };
  }
  return exported;
};

function snapshot() {
  return {
    type: 'ws-observe',
    hooked,
    maxBuffered,
    pongCalls
  };
}

process.on('message', (msg) => {
  if (msg && msg.type === 'ws-observe-request' && typeof process.send === 'function') {
    process.send(snapshot());
  }
});

module.exports = { snapshot };

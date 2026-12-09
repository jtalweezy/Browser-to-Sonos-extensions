'use strict';

// Test-only preload for the companion process.
// SonosAdapter.play waits through several fixed delays while it retries
// SetAVTransportURI. Those waits do not change which SOAP actions run.
// Shrink only those playback delays so the suite can observe the full
// action sequence. Leave every other timer, including the 5s SSDP wait
// and the 300ms gap inside the queue fallback, on the real clock.
const originalSetTimeout = globalThis.setTimeout;

globalThis.setTimeout = function shortenPlaybackDelay(fn, ms, ...args) {
  let delay = ms;
  if (typeof ms === 'number' && (ms === 500 || ms === 3000 || ms === 12000)) {
    const stack = new Error().stack || '';
    if (stack.includes('sonos-adapter')) {
      delay = 1;
    }
  }
  return originalSetTimeout(fn, delay, ...args);
};

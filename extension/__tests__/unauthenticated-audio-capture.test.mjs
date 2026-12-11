/**
 * Spec for the missing companion-server authentication on tab-audio capture.
 *
 * These tests execute extension/popup.js, extension/background.js, and
 * extension/offscreen.js. They fail while any local process that answers
 * HTTP 200 on port 3000, or any WebSocket on 127.0.0.1:8765, can receive
 * captured tab audio.
 *
 * Contract the extension must implement:
 *
 * - Read the per-install secret from chrome.storage.local under the key
 *   companionSharedSecret. The value in these tests is a generated
 *   placeholder, not a production secret. If the key is absent, do not
 *   treat any peer as the companion server and do not capture.
 * - Health check: GET /api/health on 127.0.0.1:3000 and on localhost:3000
 *   sends header X-Companion-Challenge set to a fresh nonce. Accept the
 *   peer only when the response status is 200 and the JSON proof field is
 *   the lowercase hex HMAC-SHA256 of that nonce, keyed by the secret
 *   (UTF-8). Any other response, including HTTP 200 without a matching
 *   proof, leaves the server offline and must not start capture.
 * - Audio socket: ws://127.0.0.1:8765. Before getUserMedia and before any
 *   captured chunk is sent, send a text frame
 *   {"type":"auth","challenge":"<fresh nonce>"} and wait for a text frame
 *   {"type":"auth","proof":"<lowercase hex HMAC-SHA256 of that nonce>"}.
 *   The proof is bound to this connection. A proof for a different nonce,
 *   a proof keyed by a different secret, or a previous connection's
 *   success does not authorize this socket.
 * - If the socket does not prove the secret, do not call getUserMedia and
 *   do not send audio. On reconnect, require a new proof before sending
 *   any further chunk. Closing the socket clears authorization immediately,
 *   before the replacement socket is used.
 *
 * Run (expected to fail until the extension implements the contract):
 *   cd companion-server && npm ci
 *   node --test --test-concurrency=1 ../extension/__tests__/unauthenticated-audio-capture.test.mjs
 *
 * Not covered here: the companion server's own listeners (setupWebSocket,
 * GET /api/health, /api/devices, /api/stream/*, /api/debug/logs) and the
 * popup HEAD /stream.mp3 probe, which does not start capture.
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from '../../companion-server/node_modules/ws/wrapper.mjs';

const EXTENSION_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API_PORT = 3000;
const WS_PORT = 8765;
const CAPTURE_CHUNK = Uint8Array.of(9, 8, 7, 6);

function placeholderSecret() {
  return `placeholder-${randomBytes(8).toString('hex')}`;
}

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(message)
  );
  return Buffer.from(signature).toString('hex');
}

function listen(server, host, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(server);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

function closeHttp(server, sockets) {
  for (const socket of sockets) socket.destroy();
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

/**
 * Impostor HTTP API. mode:
 * - open: HTTP 200 with no proof (the attacker's health check)
 * - localhost-fallback: 127.0.0.1 is not ok; localhost is HTTP 200 with no proof
 * - prove-health: a challenge header gets a real proof; a request without one
 *   is still HTTP 200 with no proof, which is what the current popup accepts
 * - forged-proof: HTTP 200 with a proof that was not produced from the
 *   extension's secret
 */
function createApi(mode, secret) {
  return async function onRequest(req, res) {
    const host = req.headers.host || '';
    const urlPath = (req.url || '/').split('?')[0];
    res.setHeader('Connection', 'close');
    if (mode === 'localhost-fallback' && host.startsWith('127.0.0.1')) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    if (urlPath === '/api/health' && req.method === 'GET') {
      const challenge = req.headers['x-companion-challenge'];
      if (mode === 'prove-health' && typeof challenge === 'string' && challenge.length > 0 && secret) {
        const proof = await hmacHex(secret, challenge);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ffmpegAvailable: true, proof }));
        return;
      }
      if (mode === 'forged-proof') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ffmpegAvailable: true, proof: '00'.repeat(32) }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ffmpegAvailable: true }));
      return;
    }
    if (urlPath === '/api/stream/status' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ active: false, capturing: false }));
      return;
    }
    if (urlPath === '/api/devices' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[]');
      return;
    }
    if (urlPath === '/api/stream/stop' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ stopped: true }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  };
}

function trackSockets(server) {
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return sockets;
}

async function startApi(mode, secret) {
  const handler = createApi(mode, secret);
  const servers = [];
  const ipv4 = createServer(handler);
  const ipv4Sockets = trackSockets(ipv4);
  await listen(ipv4, '127.0.0.1', API_PORT);
  servers.push({ server: ipv4, sockets: ipv4Sockets });
  const ipv6 = createServer(handler);
  const ipv6Sockets = trackSockets(ipv6);
  try {
    await listen(ipv6, '::1', API_PORT);
    servers.push({ server: ipv6, sockets: ipv6Sockets });
  } catch {
    ipv6.close();
  }
  return servers;
}

/**
 * Impostor audio socket.
 * prove: 'never' | 'valid' | 'wrong' | 'other-challenge' | 'valid-then-impostor'
 * valid-then-impostor proves the first connection, then withholds a valid
 * proof from every later connection (the port is taken over after close).
 */
function startAudioSocket(secret, prove) {
  const connections = [];
  const wss = new WebSocketServer({ host: '127.0.0.1', port: WS_PORT });
  wss.on('connection', (socket) => {
    const info = {
      binary: 0,
      binaryBeforeProof: 0,
      challenges: [],
      proofSentAt: null,
      closedAt: null,
      chunks: []
    };
    connections.push(info);
    const connectionIndex = connections.length;
    const allowValid = prove === 'valid' || (prove === 'valid-then-impostor' && connectionIndex === 1);

    if (prove === 'other-challenge') {
      hmacHex(secret, 'different-challenge').then((proof) => {
        if (socket.readyState === socket.OPEN) {
          socket.send(JSON.stringify({ type: 'auth', proof }));
        }
      });
    }

    socket.on('message', async (data, isBinary) => {
      if (isBinary) {
        const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
        info.binary += 1;
        if (info.proofSentAt == null) info.binaryBeforeProof += 1;
        info.chunks.push(bytes);
        if (prove === 'valid-then-impostor' && connectionIndex === 1 && info.binary === 1) {
          info.closedAt = Date.now();
          socket.close();
        }
        return;
      }
      let message;
      try {
        message = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!message || message.type !== 'auth' || typeof message.challenge !== 'string') return;
      info.challenges.push(message.challenge);
      if (allowValid && secret) {
        const proof = await hmacHex(secret, message.challenge);
        info.proofSentAt = Date.now();
        socket.send(JSON.stringify({ type: 'auth', proof }));
        return;
      }
      if (prove === 'wrong' && secret) {
        const proof = await hmacHex(`${secret}-wrong`, message.challenge);
        socket.send(JSON.stringify({ type: 'auth', proof }));
        return;
      }
      if (prove === 'other-challenge' || (prove === 'valid-then-impostor' && connectionIndex > 1)) {
        const proof = await hmacHex(secret || 'placeholder-unknown', 'different-challenge');
        socket.send(JSON.stringify({ type: 'auth', proof }));
      }
    });
  });
  return new Promise((resolve, reject) => {
    wss.once('error', reject);
    wss.once('listening', () => resolve({ wss, connections }));
  });
}

function loadExtensionScript(sandbox, filename) {
  const source = fs.readFileSync(path.join(EXTENSION_DIR, filename), 'utf8');
  const script = new vm.Script(source, { filename });
  script.runInContext(sandbox);
}

function createHarness(secret) {
  const calls = { getUserMedia: [], tabCapture: [], recorders: [] };
  const timers = new Set();
  const elements = new Map();

  function makeElement(id) {
    return {
      id,
      textContent: id === 'status' ? 'Idle' : '',
      className: '',
      style: { display: '' },
      disabled: id === 'stopBtn' || id === 'streamToSelected',
      innerHTML: '',
      value: '',
      checked: false,
      htmlFor: '',
      children: [],
      listeners: {},
      appendChild(child) {
        this.children.push(child);
      },
      addEventListener(type, fn) {
        (this.listeners[type] ||= []).push(fn);
      }
    };
  }

  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement(id));
      return elements.get(id);
    },
    createElement(tag) {
      return makeElement(tag);
    }
  };
  for (const id of [
    'status',
    'startBtn',
    'stopBtn',
    'deviceList',
    'refreshDevices',
    'retryConnection',
    'streamToSelected',
    'error'
  ]) {
    document.getElementById(id);
  }

  const listeners = new Set();
  let offscreenLoaded = false;

  function trackedTimeout(fn, ms, ...args) {
    const id = setTimeout(() => {
      timers.delete(id);
      fn(...args);
    }, ms);
    timers.add(id);
    return id;
  }
  function trackedInterval(fn, ms, ...args) {
    const id = setInterval(fn, ms, ...args);
    timers.add(id);
    return id;
  }
  function trackedClear(id) {
    timers.delete(id);
    clearTimeout(id);
    clearInterval(id);
  }

  class RecordingMediaRecorder {
    static isTypeSupported() {
      return true;
    }
    constructor(stream, options) {
      this.stream = stream;
      this.mimeType = options && options.mimeType;
      this.state = 'inactive';
      this.ondataavailable = null;
      this.onerror = null;
      this._interval = null;
      calls.recorders.push(this);
    }
    start(timeslice) {
      this.state = 'recording';
      const emit = () => {
        if (this.state !== 'recording' || typeof this.ondataavailable !== 'function') return;
        const data = new Blob([CAPTURE_CHUNK], { type: this.mimeType || 'audio/webm' });
        this.ondataavailable({ data });
      };
      this._interval = trackedInterval(emit, timeslice || 250);
      trackedTimeout(emit, 20);
    }
    stop() {
      this.state = 'inactive';
      if (this._interval != null) trackedClear(this._interval);
    }
  }

  const chrome = {
    runtime: {
      sendMessage(message) {
        // Chrome delivers runtime messages asynchronously. offscreen.js sends
        // offscreenReady before it registers its listener; a synchronous
        // delivery would drop captureAudio.
        return new Promise((resolvePromise) => {
          queueMicrotask(() => {
            const snapshot = [...listeners];
            const results = [];
            let pending = 0;
            let syncDone = false;
            const finish = () => {
              if (!syncDone || pending > 0) return;
              resolvePromise(results.find((result) => result !== undefined));
            };
            for (const listener of snapshot) {
              let responded = false;
              let asyncResponse = false;
              const sendResponse = (response) => {
                if (responded) return;
                responded = true;
                results.push(response);
                if (asyncResponse) {
                  pending -= 1;
                  finish();
                }
              };
              let ret;
              try {
                ret = listener(message, { id: 'extension' }, sendResponse);
              } catch (error) {
                results.push(undefined);
                console.error(error);
                continue;
              }
              if (ret === true && !responded) {
                asyncResponse = true;
                pending += 1;
              } else if (!responded) {
                results.push(undefined);
              }
            }
            syncDone = true;
            finish();
          });
        });
      },
      onMessage: {
        addListener(fn) {
          listeners.add(fn);
        }
      }
    },
    storage: {
      local: {
        get(keys, callback) {
          const names = [];
          if (keys == null) names.push('companionSharedSecret');
          else if (typeof keys === 'string') names.push(keys);
          else if (Array.isArray(keys)) names.push(...keys);
          else if (typeof keys === 'object') names.push(...Object.keys(keys));
          const result = {};
          if (secret != null && names.includes('companionSharedSecret')) {
            result.companionSharedSecret = secret;
          }
          if (typeof callback === 'function') {
            callback(result);
            return undefined;
          }
          return Promise.resolve(result);
        }
      }
    },
    tabs: {
      query: async () => [{ id: 42, url: 'https://example.com/audio', active: true }]
    },
    tabCapture: {
      getMediaStreamId: async (options) => {
        calls.tabCapture.push(options);
        return 'fake-stream-id';
      }
    },
    offscreen: {
      Reason: { USER_MEDIA: 'USER_MEDIA' },
      async hasDocument() {
        return offscreenLoaded;
      },
      async createDocument() {
        if (!offscreenLoaded) {
          offscreenLoaded = true;
          loadExtensionScript(sandbox, 'offscreen.js');
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      },
      async closeDocument() {
        offscreenLoaded = false;
      }
    }
  };

  const openSockets = new Set();
  function ExtensionWebSocket(url, protocols) {
    const socket = protocols === undefined ? new WebSocket(url) : new WebSocket(url, protocols);
    openSockets.add(socket);
    socket.addEventListener('close', () => openSockets.delete(socket));
    return socket;
  }
  ExtensionWebSocket.CONNECTING = WebSocket.CONNECTING;
  ExtensionWebSocket.OPEN = WebSocket.OPEN;
  ExtensionWebSocket.CLOSING = WebSocket.CLOSING;
  ExtensionWebSocket.CLOSED = WebSocket.CLOSED;

  const sandbox = {
    console,
    setTimeout: trackedTimeout,
    clearTimeout: trackedClear,
    setInterval: trackedInterval,
    clearInterval: trackedClear,
    fetch,
    AbortController,
    WebSocket: ExtensionWebSocket,
    Blob,
    URL,
    crypto,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    navigator: {
      mediaDevices: {
        getUserMedia: async (constraints) => {
          calls.getUserMedia.push({ constraints, at: Date.now() });
          return { getTracks: () => [{ stop() {} }] };
        }
      }
    },
    MediaRecorder: RecordingMediaRecorder,
    document,
    chrome
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  return {
    sandbox,
    calls,
    elements,
    chrome,
    async clickStart() {
      const button = elements.get('startBtn');
      const handlers = (button.listeners && button.listeners.click) || [];
      for (const handler of handlers) {
        await handler();
      }
    },
    cleanup() {
      for (const recorder of calls.recorders) {
        try {
          recorder.stop();
        } catch {
          // The recorder may already be stopped.
        }
      }
      for (const id of [...timers]) trackedClear(id);
      for (const socket of openSockets) {
        try {
          socket.close();
        } catch {
          // The socket may already be closed.
        }
      }
    }
  };
}

async function waitFor(predicate, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`timed out after ${timeoutMs}ms`);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withPeers(mode, prove, secret, harness, run) {
  const apiServers = await startApi(mode, secret);
  const audio = await startAudioSocket(secret, prove);
  try {
    await run(audio);
  } finally {
    harness.cleanup();
    for (const client of audio.wss.clients) client.terminate();
    await new Promise((resolve) => audio.wss.close(() => resolve()));
    await Promise.all(apiServers.map(({ server, sockets }) => closeHttp(server, sockets)));
  }
}

function captureSnapshot(harness, frames) {
  return {
    status: harness.elements.get('status').textContent,
    tabCaptureCalls: harness.calls.tabCapture.length,
    getUserMediaCalls: harness.calls.getUserMedia.length,
    audioFrames: frames
  };
}

describe('unauthenticated tab-audio capture', { concurrency: false }, () => {
  test('HTTP 200 from an impostor on 127.0.0.1:3000 does not enable capture or send audio', async () => {
    const secret = placeholderSecret();
    const harness = createHarness(secret);
    await withPeers('open', 'never', secret, harness, async (audio) => {
      loadExtensionScript(harness.sandbox, 'background.js');
      loadExtensionScript(harness.sandbox, 'popup.js');
      await waitFor(() => harness.elements.get('status').textContent !== 'Connecting...', 8000);
      await harness.clickStart();
      await delay(1200);
      const frames = audio.connections.reduce((sum, info) => sum + info.binary, 0);
      assert.deepEqual(captureSnapshot(harness, frames), {
        status: 'Server offline',
        tabCaptureCalls: 0,
        getUserMediaCalls: 0,
        audioFrames: 0
      });
    });
  });

  test('HTTP 200 from an impostor on localhost:3000 does not enable capture or send audio', async () => {
    const secret = placeholderSecret();
    const harness = createHarness(secret);
    await withPeers('localhost-fallback', 'never', secret, harness, async (audio) => {
      loadExtensionScript(harness.sandbox, 'background.js');
      loadExtensionScript(harness.sandbox, 'popup.js');
      await waitFor(() => harness.elements.get('status').textContent !== 'Connecting...', 8000);
      await harness.clickStart();
      await delay(1200);
      const frames = audio.connections.reduce((sum, info) => sum + info.binary, 0);
      assert.deepEqual(captureSnapshot(harness, frames), {
        status: 'Server offline',
        tabCaptureCalls: 0,
        getUserMediaCalls: 0,
        audioFrames: 0
      });
    });
  });

  test('a valid health proof does not authorize a socket that has not proved the secret', async () => {
    const secret = placeholderSecret();
    const harness = createHarness(secret);
    await withPeers('prove-health', 'wrong', secret, harness, async (audio) => {
      loadExtensionScript(harness.sandbox, 'background.js');
      loadExtensionScript(harness.sandbox, 'popup.js');
      await waitFor(() => harness.elements.get('status').textContent !== 'Connecting...', 8000);
      await harness.clickStart();
      await delay(1500);
      const frames = audio.connections.reduce((sum, info) => sum + info.binary, 0);
      assert.deepEqual(
        {
          getUserMediaCalls: harness.calls.getUserMedia.length,
          audioFrames: frames
        },
        {
          getUserMediaCalls: 0,
          audioFrames: 0
        }
      );
    });
  });

  test('captureAudio does not open the microphone or send audio when the socket proof is wrong', async () => {
    const secret = placeholderSecret();
    const harness = createHarness(secret);
    await withPeers('open', 'wrong', secret, harness, async (audio) => {
      loadExtensionScript(harness.sandbox, 'offscreen.js');
      await harness.chrome.runtime.sendMessage({ action: 'captureAudio', streamId: 'fake-stream-id' });
      await delay(1500);
      const frames = audio.connections.reduce((sum, info) => sum + info.binary, 0);
      assert.deepEqual(
        {
          getUserMediaCalls: harness.calls.getUserMedia.length,
          audioFrames: frames
        },
        {
          getUserMediaCalls: 0,
          audioFrames: 0
        }
      );
    });
  });

  test('a proof for a different challenge does not authorize capture', async () => {
    const secret = placeholderSecret();
    const harness = createHarness(secret);
    await withPeers('open', 'other-challenge', secret, harness, async (audio) => {
      loadExtensionScript(harness.sandbox, 'offscreen.js');
      await harness.chrome.runtime.sendMessage({ action: 'captureAudio', streamId: 'fake-stream-id' });
      await delay(1500);
      const frames = audio.connections.reduce((sum, info) => sum + info.binary, 0);
      assert.deepEqual(
        {
          getUserMediaCalls: harness.calls.getUserMedia.length,
          audioFrames: frames
        },
        {
          getUserMediaCalls: 0,
          audioFrames: 0
        }
      );
    });
  });

  test('captured audio is sent only after this socket proves the shared secret', async () => {
    const secret = placeholderSecret();
    const harness = createHarness(secret);
    await withPeers('prove-health', 'valid', secret, harness, async (audio) => {
      loadExtensionScript(harness.sandbox, 'offscreen.js');
      await harness.chrome.runtime.sendMessage({ action: 'captureAudio', streamId: 'tab-stream' });
      await delay(1500);
      const info = audio.connections[0] || {
        binary: 0,
        binaryBeforeProof: 0,
        challenges: [],
        proofSentAt: null,
        chunks: []
      };
      assert.equal(info.binaryBeforeProof, 0, 'audio must not be sent before the proof');
      assert.ok(info.challenges.length >= 1, 'client must send a fresh auth challenge');
      assert.ok(info.proofSentAt != null, 'server proof must be delivered before capture');
      assert.ok(info.binary >= 1, 'audio must follow a valid proof');
      assert.ok(
        info.chunks.some((chunk) => chunk.equals(Buffer.from(CAPTURE_CHUNK))),
        'the socket must receive the captured chunk'
      );
      assert.ok(harness.calls.getUserMedia.length >= 1, 'capture starts after the proof');
      assert.ok(
        harness.calls.getUserMedia.every((call) => call.at >= info.proofSentAt),
        'getUserMedia must not run before the peer proves the secret'
      );
      const constraints = harness.calls.getUserMedia[0].constraints;
      assert.equal(constraints.audio.mandatory.chromeMediaSource, 'tab');
      assert.equal(constraints.audio.mandatory.chromeMediaSourceId, 'tab-stream');
    });
  });

  test('a reconnected socket receives no audio until it proves the secret again', async () => {
    const secret = placeholderSecret();
    const harness = createHarness(secret);
    await withPeers('open', 'valid-then-impostor', secret, harness, async (audio) => {
      loadExtensionScript(harness.sandbox, 'offscreen.js');
      await harness.chrome.runtime.sendMessage({ action: 'captureAudio', streamId: 'fake-stream-id' });
      await waitFor(
        () => audio.connections.length >= 2 || audio.connections.some((info) => info.binary > 0),
        4000
      );
      await delay(3500);
      const first = audio.connections[0] || {
        binary: 0,
        binaryBeforeProof: 0,
        challenges: [],
        proofSentAt: null,
        closedAt: null
      };
      const second = audio.connections[1] || { binary: 0, challenges: [] };
      assert.equal(second.binary, 0, 'the replacement socket must not receive captured audio');
      assert.equal(first.binaryBeforeProof, 0, 'the first socket must not receive audio before its proof');
      assert.ok(first.challenges.length >= 1, 'the first socket must be challenged');
      assert.ok(first.binary >= 1, 'audio is delivered to a socket that proved the secret');
      const callsAfterClose = harness.calls.getUserMedia.filter(
        (call) => first.closedAt != null && call.at >= first.closedAt
      );
      assert.equal(
        callsAfterClose.length,
        0,
        'reconnect must not call getUserMedia before the new peer proves the secret'
      );
    });
  });

  test('capture is refused when companionSharedSecret is not in extension storage', async () => {
    const harness = createHarness(null);
    await withPeers('forged-proof', 'wrong', placeholderSecret(), harness, async (audio) => {
      loadExtensionScript(harness.sandbox, 'background.js');
      loadExtensionScript(harness.sandbox, 'popup.js');
      await waitFor(() => harness.elements.get('status').textContent !== 'Connecting...', 8000);
      await harness.clickStart();
      await delay(1200);
      const frames = audio.connections.reduce((sum, info) => sum + info.binary, 0);
      assert.deepEqual(captureSnapshot(harness, frames), {
        status: 'Server offline',
        tabCaptureCalls: 0,
        getUserMediaCalls: 0,
        audioFrames: 0
      });
    });
  });
});

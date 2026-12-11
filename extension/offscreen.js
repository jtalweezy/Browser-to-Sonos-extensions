const WS_URL = 'ws://127.0.0.1:8765';
const RECONNECT_DELAY_MS = 2000;
const AUTH_TIMEOUT_MS = 5000;
const SECRET_STORAGE_KEY = 'companionSharedSecret';
let mediaRecorder = null;
let stream = null;
// Only ever holds a socket whose peer proved the companion secret on that connection.
let ws = null;
let connecting = null;
let reconnectTimeout = null;

chrome.runtime.sendMessage({ action: 'offscreenReady' });

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === 'captureAudio') {
    startCapture(msg.streamId);
    sendResponse({ ok: true });
  }
  if (msg.action === 'stopCapture') {
    stopCapture();
    sendResponse({ ok: true });
  }
});

function isCapturing() {
  return mediaRecorder && mediaRecorder.state === 'recording';
}

function scheduleReconnect() {
  if (reconnectTimeout || !isCapturing()) return;
  reconnectTimeout = setTimeout(() => {
    reconnectTimeout = null;
    if (!isCapturing()) return;
    connectWebSocket()
      .then(() => console.log('[offscreen] WebSocket reconnected'))
      .catch(() => scheduleReconnect());
  }, RECONNECT_DELAY_MS);
}

function randomNonce() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmacSha256Hex(secret, message) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return Array.from(new Uint8Array(signature), (b) => b.toString(16).padStart(2, '0')).join('');
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Offscreen documents may not expose chrome.storage; fall back to asking the service worker.
async function loadCompanionSecret() {
  let secret;
  if (chrome.storage && chrome.storage.local) {
    const result = await chrome.storage.local.get(SECRET_STORAGE_KEY);
    secret = result && result[SECRET_STORAGE_KEY];
  } else {
    const response = await chrome.runtime.sendMessage({ action: 'getCompanionSecret' });
    secret = response && response.secret;
  }
  return typeof secret === 'string' && secret.length > 0 ? secret : null;
}

function openAuthenticatedSocket(secret) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(WS_URL);
    socket.binaryType = 'arraybuffer';
    const challenge = randomNonce();
    const expectedProof = hmacSha256Hex(secret, challenge);
    let settled = false;
    const fail = (message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // The socket may already be closed.
      }
      reject(new Error(message));
    };
    const timer = setTimeout(() => fail('Companion server did not prove the shared secret'), AUTH_TIMEOUT_MS);
    socket.onopen = () => socket.send(JSON.stringify({ type: 'auth', challenge }));
    socket.onmessage = async (event) => {
      if (settled) return;
      if (typeof event.data !== 'string') {
        fail('Unexpected data before authentication');
        return;
      }
      let msg = null;
      try {
        msg = JSON.parse(event.data);
      } catch {
        msg = null;
      }
      if (!msg || msg.type !== 'auth') {
        fail('Unexpected message before authentication');
        return;
      }
      const ok = constantTimeEqual(msg.proof, await expectedProof);
      if (settled) return;
      if (!ok) {
        fail('Companion server did not prove the shared secret');
        return;
      }
      if (typeof msg.challenge === 'string' && msg.challenge.length > 0) {
        const clientProof = await hmacSha256Hex(secret, msg.challenge);
        if (settled || socket.readyState !== WebSocket.OPEN) {
          fail('WebSocket closed during authentication');
          return;
        }
        socket.send(JSON.stringify({ type: 'auth', proof: clientProof }));
      }
      settled = true;
      clearTimeout(timer);
      socket.onmessage = null;
      resolve(socket);
    };
    socket.onerror = () => fail('WebSocket connection failed');
    socket.onclose = () => {
      if (ws === socket) {
        ws = null;
        scheduleReconnect();
      }
      fail('WebSocket closed during authentication');
    };
  });
}

function connectWebSocket() {
  if (ws && ws.readyState === WebSocket.OPEN) return Promise.resolve(ws);
  if (connecting) return connecting;
  connecting = (async () => {
    const secret = await loadCompanionSecret();
    if (!secret) throw new Error('Companion secret is not set');
    const socket = await openAuthenticatedSocket(secret);
    if (socket.readyState !== WebSocket.OPEN) throw new Error('WebSocket closed after authentication');
    ws = socket;
    return socket;
  })().finally(() => {
    connecting = null;
  });
  return connecting;
}

async function startCapture(streamId) {
  try {
    await connectWebSocket();
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId
        }
      },
      video: false
    });
    const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus'
      : 'audio/webm';
    mediaRecorder = new MediaRecorder(stream, { mimeType });
    mediaRecorder.ondataavailable = (e) => {
      if (e.data.size > 0 && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(e.data);
      }
    };
    mediaRecorder.start(250);
  } catch (err) {
    console.error('Capture failed:', err);
    stopCapture();
    chrome.runtime.sendMessage({ action: 'captureFailed', error: err.message || String(err) });
  }
}

function stopCapture() {
  if (reconnectTimeout) {
    clearTimeout(reconnectTimeout);
    reconnectTimeout = null;
  }
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    mediaRecorder.stop();
  }
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
  mediaRecorder = null;
  if (ws) {
    const socket = ws;
    ws = null;
    socket.close();
  }
}

const WS_URL = 'ws://127.0.0.1:8765';
const RECONNECT_DELAY_MS = 2000;
let mediaRecorder = null;
let stream = null;
let ws = null;
let reconnectTimeout = null;
let wsToken = null;

chrome.runtime.sendMessage({ action: 'offscreenReady' });

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === 'captureAudio') {
    startCapture(msg.streamId, msg.wsToken);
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

function connectWebSocket() {
  return new Promise((resolve, reject) => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      resolve(ws);
      return;
    }
    if (!wsToken) {
      reject(new Error('No server token'));
      return;
    }
    ws = new WebSocket(`${WS_URL}/?token=${encodeURIComponent(wsToken)}`);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => resolve(ws);
    ws.onerror = () => {
      ws = null;
      reject(new Error('WebSocket connection failed'));
    };
    ws.onclose = () => {
      ws = null;
      scheduleReconnect();
    };
  });
}

async function startCapture(streamId, token) {
  wsToken = token || null;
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
  wsToken = null;
  if (ws) {
    ws.close();
    ws = null;
  }
}

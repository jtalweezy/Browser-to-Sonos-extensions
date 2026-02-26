const WS_URL = 'ws://127.0.0.1:8765';
const OFFSCREEN_DOC_PATH = 'offscreen.html';

let ws = null;
let offscreenCreated = false;

async function createOffscreen() {
  const existing = await chrome.offscreen.hasDocument();
  if (existing) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_DOC_PATH,
    reasons: [chrome.offscreen.Reason.USER_MEDIA],
    justification: 'Capture tab audio for streaming to Sonos'
  });
  offscreenCreated = true;
}

async function closeOffscreen() {
  if (!offscreenCreated) return;
  await chrome.offscreen.closeDocument();
  offscreenCreated = false;
}

function connectWebSocket() {
  if (ws && ws.readyState === WebSocket.OPEN) return ws;
  ws = new WebSocket(WS_URL);
  ws.binaryType = 'arraybuffer';
  ws.onclose = () => {
    ws = null;
  };
  ws.onerror = () => {
    ws = null;
  };
  return ws;
}

function sendAudioToServer(data) {
  if (ws && ws.readyState === WebSocket.OPEN && data && data.size > 0) {
    ws.send(data);
  }
}

let pendingStreamId = null;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === 'startStreaming') {
    (async () => {
      try {
        const tabId = msg.tabId;
        if (!tabId) throw new Error('No tab ID');
        const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
        pendingStreamId = streamId;
        await createOffscreen();
        connectWebSocket();
        if (pendingStreamId) {
          chrome.runtime.sendMessage({ action: 'captureAudio', streamId: pendingStreamId });
          pendingStreamId = null;
        }
        sendResponse({ ok: true });
      } catch (err) {
        pendingStreamId = null;
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }
  if (msg.action === 'offscreenReady') {
    if (pendingStreamId) {
      chrome.runtime.sendMessage({ action: 'captureAudio', streamId: pendingStreamId });
      pendingStreamId = null;
    }
  }
  if (msg.action === 'stopStreaming') {
    (async () => {
      chrome.runtime.sendMessage({ action: 'stopCapture' });
      if (ws) {
        ws.close();
        ws = null;
      }
      await closeOffscreen();
      chrome.runtime.sendMessage({ action: 'streamingStopped' });
      sendResponse({ ok: true });
    })();
    return true;
  }
  if (msg.action === 'audioChunk') {
    sendAudioToServer(msg.data);
  }
});

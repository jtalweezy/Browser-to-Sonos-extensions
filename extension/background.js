const OFFSCREEN_DOC_PATH = 'offscreen.html';
const COMPANION_SECRET_KEY = 'companionSharedSecret';

let offscreenCreated = false;
let isStreaming = false;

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
  const existing = await chrome.offscreen.hasDocument();
  if (!existing) {
    offscreenCreated = false;
    return;
  }
  await chrome.offscreen.closeDocument();
  offscreenCreated = false;
}

let pendingStreamId = null;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === 'startStreaming') {
    (async () => {
      try {
        const streamId = msg.streamId;
        if (!streamId) throw new Error('No stream ID');
        pendingStreamId = streamId;
        await createOffscreen();
        if (pendingStreamId) {
          chrome.runtime.sendMessage({ action: 'captureAudio', streamId: pendingStreamId });
          pendingStreamId = null;
        }
        isStreaming = true;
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
      await closeOffscreen();
      isStreaming = false;
      chrome.runtime.sendMessage({ action: 'streamingStopped' });
      sendResponse({ ok: true });
    })();
    return true;
  }
  if (msg.action === 'getCompanionSecret') {
    chrome.storage.local.get(COMPANION_SECRET_KEY).then((result) => {
      sendResponse({ secret: (result && result[COMPANION_SECRET_KEY]) || null });
    });
    return true;
  }
  if (msg.action === 'captureFailed') {
    isStreaming = false;
    chrome.runtime.sendMessage({ action: 'streamingStopped', error: msg.error });
  }
  if (msg.action === 'hasOffscreen') {
    chrome.offscreen.hasDocument().then((exists) => {
      sendResponse({ hasOffscreen: exists, isStreaming });
    });
    return true;
  }
});

const OFFSCREEN_DOC_PATH = 'offscreen.html';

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

let pendingCapture = null;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === 'startStreaming') {
    (async () => {
      try {
        const streamId = msg.streamId;
        if (!streamId) throw new Error('No stream ID');
        if (!msg.wsToken) throw new Error('No server token');
        pendingCapture = { streamId, wsToken: msg.wsToken };
        await createOffscreen();
        if (pendingCapture) {
          chrome.runtime.sendMessage({ action: 'captureAudio', ...pendingCapture });
          pendingCapture = null;
        }
        isStreaming = true;
        sendResponse({ ok: true });
      } catch (err) {
        pendingCapture = null;
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }
  if (msg.action === 'offscreenReady') {
    if (pendingCapture) {
      chrome.runtime.sendMessage({ action: 'captureAudio', ...pendingCapture });
      pendingCapture = null;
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
  if (msg.action === 'hasOffscreen') {
    chrome.offscreen.hasDocument().then((exists) => {
      sendResponse({ hasOffscreen: exists, isStreaming });
    });
    return true;
  }
});

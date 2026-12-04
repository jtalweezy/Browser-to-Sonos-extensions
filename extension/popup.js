const API_HOSTS = ['http://127.0.0.1:3000', 'http://localhost:3000'];
const STREAM_HOSTS = ['http://127.0.0.1:8000', 'http://localhost:8000'];
let API_BASE = API_HOSTS[0];

const statusEl = document.getElementById('status');
const startBtn = document.getElementById('startBtn');
const stopBtn = document.getElementById('stopBtn');
const deviceListEl = document.getElementById('deviceList');
const refreshBtn = document.getElementById('refreshDevices');
const retryBtn = document.getElementById('retryConnection');
const streamToSelectedBtn = document.getElementById('streamToSelected');
const errorEl = document.getElementById('error');
const apiTokenInput = document.getElementById('apiToken');
const saveTokenBtn = document.getElementById('saveToken');

const API_TOKEN_STORAGE_KEY = 'companionApiToken';
const UNAUTHORIZED_MESSAGE = 'Companion server rejected the API token. Paste the token shown in the server console (or COMPANION_API_TOKEN) and click Save.';
let apiToken = '';

async function loadApiToken() {
  const stored = await chrome.storage.local.get(API_TOKEN_STORAGE_KEY);
  apiToken = stored[API_TOKEN_STORAGE_KEY] || '';
  apiTokenInput.value = apiToken;
}

async function saveApiToken() {
  apiToken = apiTokenInput.value.trim();
  await chrome.storage.local.set({ [API_TOKEN_STORAGE_KEY]: apiToken });
  fetchDevices();
}

function apiFetch(base, path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (apiToken) headers.Authorization = `Bearer ${apiToken}`;
  return fetch(`${base}${path}`, { ...options, headers });
}

let devices = [];
let selectedDeviceIds = [];
let serverOnline = false;
let lastConnectionError = null;
let retryTimeoutId = null;
let retryIntervalId = null;
let startedStreamingThisSession = false;

async function checkServerConnection() {
  for (const base of API_HOSTS) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const res = await apiFetch(base, '/api/health', { signal: controller.signal });
      clearTimeout(timeout);
      if (res.ok) {
        API_BASE = base;
        serverOnline = true;
        return true;
      }
      if (res.status === 401 || res.status === 403) {
        API_BASE = base;
        lastConnectionError = UNAUTHORIZED_MESSAGE;
        serverOnline = false;
        return false;
      }
    } catch (err) {
      continue;
    }
  }
  let streamReachable = false;
  for (const base of STREAM_HOSTS) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 3000);
      const r = await fetch(`${base}/stream.mp3`, { method: 'HEAD', signal: ctrl.signal });
      clearTimeout(t);
      if (r.ok) {
        streamReachable = true;
        break;
      }
    } catch {
      continue;
    }
  }
  lastConnectionError = streamReachable ? 'Stream server reachable but API not responding. Restart the companion server.' : null;
  serverOnline = false;
  return false;
}

function stopRetryInterval() {
  if (retryTimeoutId) {
    clearTimeout(retryTimeoutId);
    retryTimeoutId = null;
  }
  if (retryIntervalId) {
    clearInterval(retryIntervalId);
    retryIntervalId = null;
  }
}

function startRetryInterval() {
  stopRetryInterval();
  retryTimeoutId = setTimeout(() => {
    retryTimeoutId = null;
    fetchDevices();
    retryIntervalId = setInterval(fetchDevices, 5000);
  }, 2000);
}

async function cleanupStaleCapture() {
  await apiFetch(API_BASE, '/api/stream/stop', { method: 'POST' }).catch(() => {});
  await chrome.runtime.sendMessage({ action: 'stopStreaming' });
  await new Promise((r) => setTimeout(r, 400));
}

async function cleanupStaleCaptureIfNeeded() {
  try {
    const res = await chrome.runtime.sendMessage({ action: 'hasOffscreen' });
    if (res && res.hasOffscreen && !res.isStreaming) {
      await cleanupStaleCapture();
    }
  } catch {
    // Ignore
  }
}

async function fetchDevices() {
  statusEl.textContent = 'Connecting...';
  statusEl.className = 'status idle';
  const connected = await checkServerConnection();
  if (!connected && lastConnectionError === UNAUTHORIZED_MESSAGE) {
    stopRetryInterval();
    statusEl.textContent = 'Token required';
    statusEl.className = 'status error';
    errorEl.textContent = UNAUTHORIZED_MESSAGE;
    if (retryBtn) retryBtn.style.display = 'none';
    deviceListEl.innerHTML = '';
    startBtn.disabled = true;
    return;
  }
  if (!connected) {
    statusEl.textContent = 'Server offline';
    statusEl.className = 'status error';
    errorEl.textContent = lastConnectionError || 'Server offline. Start the companion server first. Retrying automatically...';
    if (retryBtn) retryBtn.style.display = 'inline-block';
    deviceListEl.innerHTML = '';
    startBtn.disabled = true;
    startRetryInterval();
    return;
  }
  stopRetryInterval();
  if (retryBtn) retryBtn.style.display = 'none';
  errorEl.textContent = '';
  try {
    const statusController = new AbortController();
    const statusTimeout = setTimeout(() => statusController.abort(), 10000);
    const statusRes = await apiFetch(API_BASE, '/api/stream/status', { signal: statusController.signal }).catch(() => null);
    clearTimeout(statusTimeout);
    if (statusRes?.ok) {
      const status = await statusRes.json();
      if (status.active && status.streamUrl) {
        statusEl.textContent = 'Streaming to Sonos';
        statusEl.className = 'status streaming';
        startBtn.disabled = true;
        stopBtn.disabled = false;
      } else if (status.capturing) {
        statusEl.textContent = 'Streaming';
        statusEl.className = 'status streaming';
        startBtn.disabled = true;
        stopBtn.disabled = false;
      } else {
        statusEl.textContent = 'Idle';
        statusEl.className = 'status idle';
        startBtn.disabled = false;
        stopBtn.disabled = true;
      }
    } else {
      statusEl.textContent = 'Idle';
      statusEl.className = 'status idle';
      startBtn.disabled = false;
      stopBtn.disabled = true;
    }
    updateStreamToSelectedButton();
  } catch {
    statusEl.textContent = 'Idle';
    statusEl.className = 'status idle';
    startBtn.disabled = false;
    stopBtn.disabled = true;
  }
  await cleanupStaleCaptureIfNeeded();
  try {
    const healthRes = await apiFetch(API_BASE, '/api/health').catch(() => null);
    if (healthRes?.ok) {
      const health = await healthRes.json();
      if (health.ffmpegAvailable === false) {
        errorEl.textContent = 'Server is running but FFmpeg is not installed. Install FFmpeg and add it to PATH.';
        errorEl.className = 'error';
      }
    }
    const res = await apiFetch(API_BASE, '/api/devices');
    if (!res.ok) throw new Error('Failed to fetch devices');
    devices = await res.json();
    renderDevices();
  } catch (err) {
    errorEl.textContent = 'Failed to load devices.';
    deviceListEl.innerHTML = '';
  }
}

function updateStreamToSelectedButton() {
  const isStreaming = statusEl.textContent === 'Streaming' || statusEl.textContent === 'Streaming to Sonos';
  streamToSelectedBtn.disabled = !(serverOnline && selectedDeviceIds.length > 0 && isStreaming);
}

function renderDevices() {
  deviceListEl.innerHTML = '';
  devices.forEach((d) => {
    const div = document.createElement('div');
    div.className = 'device-item';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.id = `dev-${d.id}`;
    cb.checked = selectedDeviceIds.includes(d.id);
    cb.addEventListener('change', () => {
      if (cb.checked) {
        selectedDeviceIds.push(d.id);
      } else {
        selectedDeviceIds = selectedDeviceIds.filter((id) => id !== d.id);
      }
      updateStreamToSelectedButton();
    });
    const label = document.createElement('label');
    label.htmlFor = cb.id;
    label.textContent = `${d.name} (${d.type})`;
    div.appendChild(cb);
    div.appendChild(label);
    deviceListEl.appendChild(div);
  });
  updateStreamToSelectedButton();
}

function isCapturableTab(tab) {
  if (!tab?.url) return false;
  return tab.url.startsWith('http://') || tab.url.startsWith('https://');
}

async function getTabToStream() {
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (activeTab && isCapturableTab(activeTab)) return activeTab;
  const tabs = await chrome.tabs.query({ currentWindow: true });
  const capturable = tabs.filter((t) => isCapturableTab(t));
  return capturable[0] || null;
}

async function startStreaming(retryAfterCleanup = false) {
  errorEl.textContent = '';
  if (!serverOnline) {
    const ok = await checkServerConnection();
    if (!ok) {
      errorEl.textContent = 'Server offline. Start the companion server first.';
      return;
    }
  }
  try {
    const tab = await getTabToStream();
    if (!tab?.id) {
      throw new Error('Switch to a tab playing audio (e.g., YouTube, Spotify) and try again. Chrome internal pages cannot be captured.');
    }
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    const response = await chrome.runtime.sendMessage({ action: 'startStreaming', streamId });
    if (response && !response.ok) {
      throw new Error(response.error || 'Failed to start');
    }
    startedStreamingThisSession = true;
    statusEl.textContent = 'Streaming';
    statusEl.className = 'status streaming';
    startBtn.disabled = true;
    stopBtn.disabled = false;
    if (retryBtn) {
      retryBtn.style.display = 'none';
      retryBtn.textContent = 'Retry connection';
    }
    updateStreamToSelectedButton();
  } catch (err) {
    const msg = err.message || 'Failed to start. Switch to a tab playing audio (e.g., YouTube, Spotify) and try again.';
    const isActiveStreamError = /active stream|already captured|cannot capture/i.test(msg);
    if (isActiveStreamError && !retryAfterCleanup) {
      errorEl.textContent = 'Resetting capture...';
      await cleanupStaleCapture();
      errorEl.textContent = '';
      return startStreaming(true);
    }
    if (msg.includes('Transcoder') || msg.includes('FFmpeg') || msg.includes('ENOENT')) {
      errorEl.textContent = 'FFmpeg not found. Install FFmpeg and add it to PATH, or set FFMPEG_PATH when starting the server.';
    } else if (isActiveStreamError) {
      errorEl.textContent = 'Cannot capture tab (active stream). Click "Reset and retry" below.';
      if (retryBtn) {
        retryBtn.textContent = 'Reset and retry';
        retryBtn.style.display = 'inline-block';
      }
    } else {
      errorEl.textContent = msg;
    }
    statusEl.className = 'status error';
  }
}

async function stopStreaming() {
  errorEl.textContent = '';
  startedStreamingThisSession = false;
  try {
    await apiFetch(API_BASE, '/api/stream/stop', { method: 'POST' }).catch(() => {});
    await chrome.runtime.sendMessage({ action: 'stopStreaming' });
    statusEl.textContent = 'Idle';
    statusEl.className = 'status idle';
    startBtn.disabled = false;
    stopBtn.disabled = true;
    streamToSelectedBtn.disabled = true;
  } catch (err) {
    errorEl.textContent = err.message || 'Failed to stop';
  }
}

async function streamToSelected() {
  if (selectedDeviceIds.length === 0) {
    errorEl.textContent = 'Select at least one device';
    return;
  }
  if (streamToSelectedBtn.disabled) return;
  streamToSelectedBtn.disabled = true;
  errorEl.textContent = '';
  try {
    const res = await apiFetch(API_BASE, '/api/stream/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceIds: selectedDeviceIds })
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      const msg = data.error || 'Failed to start stream';
      throw new Error(msg);
    }
    statusEl.textContent = 'Streaming to Sonos';
    statusEl.className = 'status streaming';
  } catch (err) {
    const msg = err.message || 'Failed to stream to devices';
    const isNetworkError = msg === 'Failed to fetch' || msg === 'Load failed' || msg.includes('NetworkError');
    const isSonosError = /402|1023|SOAP.*failed|UPnPError/i.test(msg);
    if (isNetworkError) {
      errorEl.textContent = msg + '. Server may have crashed. Restart it and click Retry.';
    } else if (isSonosError) {
      errorEl.textContent = 'Sonos could not play stream (error 402). Try: (1) Run scripts/add-firewall-rule.ps1 as Admin (port 8000), (2) Start streaming first, (3) Set STREAM_HOST to your PC IP on Sonos subnet.';
    } else {
      errorEl.textContent = 'Failed to stream: ' + msg;
    }
  } finally {
    updateStreamToSelectedButton();
  }
}

startBtn.addEventListener('click', () => startStreaming());
stopBtn.addEventListener('click', stopStreaming);
refreshBtn.addEventListener('click', fetchDevices);
if (retryBtn) {
  retryBtn.addEventListener('click', () => {
    if (errorEl.textContent.includes('Cannot capture tab')) {
      errorEl.textContent = 'Resetting...';
      cleanupStaleCapture().then(() => {
        errorEl.textContent = '';
        retryBtn.style.display = 'none';
        retryBtn.textContent = 'Retry connection';
        startStreaming(true);
      });
    } else {
      fetchDevices();
    }
  });
}
streamToSelectedBtn.addEventListener('click', streamToSelected);
saveTokenBtn.addEventListener('click', saveApiToken);

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.action === 'streamingStopped') {
    startedStreamingThisSession = false;
    statusEl.textContent = 'Idle';
    statusEl.className = 'status idle';
    startBtn.disabled = !serverOnline;
    stopBtn.disabled = true;
    updateStreamToSelectedButton();
  }
});

loadApiToken().then(fetchDevices);

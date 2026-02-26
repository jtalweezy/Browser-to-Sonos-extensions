const API_BASE = 'http://127.0.0.1:3000';
const statusEl = document.getElementById('status');
const startBtn = document.getElementById('startBtn');
const stopBtn = document.getElementById('stopBtn');
const deviceListEl = document.getElementById('deviceList');
const refreshBtn = document.getElementById('refreshDevices');
const streamToSelectedBtn = document.getElementById('streamToSelected');
const errorEl = document.getElementById('error');

let devices = [];
let selectedDeviceIds = [];

async function fetchDevices() {
  try {
    const res = await fetch(`${API_BASE}/api/devices`);
    if (!res.ok) throw new Error('Failed to fetch devices');
    devices = await res.json();
    renderDevices();
    errorEl.textContent = '';
  } catch (err) {
    errorEl.textContent = 'Companion server not running. Start it first.';
    deviceListEl.innerHTML = '';
  }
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
    });
    const label = document.createElement('label');
    label.htmlFor = cb.id;
    label.textContent = `${d.name} (${d.type})`;
    div.appendChild(cb);
    div.appendChild(label);
    deviceListEl.appendChild(div);
  });
}

async function startStreaming() {
  errorEl.textContent = '';
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) {
      throw new Error('No active tab');
    }
    await chrome.runtime.sendMessage({ action: 'startStreaming', tabId: tab.id });
    statusEl.textContent = 'Streaming';
    statusEl.className = 'status streaming';
    startBtn.disabled = true;
    stopBtn.disabled = false;
    streamToSelectedBtn.disabled = false;
  } catch (err) {
    errorEl.textContent = err.message || 'Failed to start';
    statusEl.className = 'status error';
  }
}

async function stopStreaming() {
  errorEl.textContent = '';
  try {
    await fetch(`${API_BASE}/api/stream/stop`, { method: 'POST' }).catch(() => {});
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
  errorEl.textContent = '';
  try {
    const res = await fetch(`${API_BASE}/api/stream/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceIds: selectedDeviceIds })
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || 'Failed to start stream');
    }
  } catch (err) {
    errorEl.textContent = err.message || 'Failed to stream to devices';
  }
}

startBtn.addEventListener('click', startStreaming);
stopBtn.addEventListener('click', stopStreaming);
refreshBtn.addEventListener('click', fetchDevices);
streamToSelectedBtn.addEventListener('click', streamToSelected);

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.action === 'streamingStopped') {
    statusEl.textContent = 'Idle';
    statusEl.className = 'status idle';
    startBtn.disabled = false;
    stopBtn.disabled = true;
    streamToSelectedBtn.disabled = true;
  }
});

fetchDevices();

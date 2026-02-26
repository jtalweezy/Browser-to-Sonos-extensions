# Composer 1.5 Implementation Prompt: Browser-to-Sonos End-to-End Setup

**Purpose:** Copy and paste this prompt into Composer 1.5. Execute each phase in sequence. Verify each phase succeeds before proceeding. Do not skip steps. The goal is a running companion server and Chrome extension ready for testing.

**Optimization for Composer 1.5:** This prompt is structured for sequential execution. Each phase has clear steps, verification criteria, and failure handling. Composer should execute phases one at a time and confirm success before advancing.

---

## Prompt (Copy Everything Below This Line)

---

You are implementing the Browser-to-Sonos project end-to-end. Execute the following phases in strict sequence. After each phase, verify success before continuing. Stop and report any failure.

**Project context:** This project streams browser tab audio to Sonos speakers. A companion server (Node.js) receives WebSocket audio from a Chrome extension, transcodes to MP3, and serves an HTTP stream that Sonos fetches. The extension captures tab audio via chrome.tabCapture and sends it over WebSocket.

**Key paths:**
- Companion server: `companion-server/`
- Chrome extension: `extension/`
- Technical reference: `BROWSER_TO_SONOS_TECHNICAL_REPORT.md`

**Companion server endpoints (default):**
- API: http://127.0.0.1:3000
- WebSocket: ws://127.0.0.1:8765
- Stream: http://127.0.0.1:8000/stream.mp3

---

## Phase 1: Install Dependencies and Generate package-lock.json

**Objective:** Ensure companion-server has a lock file for reproducible CI builds.

**Steps:**
1. Navigate to `companion-server/`
2. Run `npm install`
3. Verify `package-lock.json` exists in `companion-server/`
4. If npm is not in PATH, report the error and suggest the user install Node.js or add it to PATH

**Verification:** `companion-server/package-lock.json` exists.

---

## Phase 2: Build and Start the Companion Server

**Objective:** Confirm the companion server builds and runs.

**Steps:**
1. In `companion-server/`, run `npm run build` (or `npx tsc`)
2. If build fails, fix TypeScript errors and retry
3. Start the server with Docker: `cd companion-server && docker compose up`
4. If Docker is not available, run `npm run dev` (requires Node.js and FFmpeg locally)
5. Wait for the server to log: "Companion server ready" and "WebSocket server on port 8765"

**Verification:**
- Server process is running
- `curl http://localhost:3000/api/stream/status` returns JSON with `active: false`
- `curl http://localhost:3000/api/devices` returns JSON (may be empty array if no Sonos on network)

**If Docker fails:** Note that `network_mode: host` may not work on Docker Desktop for Windows/Mac. If needed, switch to bridge mode and expose ports 3000, 8000, 8765.

---

## Phase 3: Git and GitHub Setup

**Objective:** Initialize version control and create the develop branch.

**Steps:**
1. If not already a git repo: `git init`
2. Create `develop` branch: `git checkout -b develop`
3. Add all files: `git add .`
4. Initial commit: `git commit -m "Initial setup: companion server and extension scaffold"`
5. If a remote exists: `git push -u origin develop`
6. If no remote: instruct the user to create a GitHub repo and add it: `git remote add origin <url>`

**Verification:** `git branch` shows `develop` (and optionally `main`).

**Note:** Skip push if no remote is configured. Document the commands for the user to run after creating the repo.

**Windows PowerShell:** Use `;` instead of `&&` for chaining commands, or run commands separately.

---

## Phase 4: Create the Chrome Extension

**Objective:** Build a Manifest V3 Chrome extension that captures tab audio and sends it to the companion server via WebSocket.

### 4.1 Extension Requirements

- **Manifest V3** with service worker
- **Permissions:** tabCapture, activeTab, storage, offscreen
- **Host permissions:** http://127.0.0.1/*, http://localhost/*
- **WebSocket:** Connect to ws://127.0.0.1:8765
- **API base:** http://127.0.0.1:3000
- **Tab capture:** Use chrome.tabCapture.getMediaStreamId() in service worker (requires user gesture from popup)
- **MediaRecorder:** Use offscreen document with getUserMedia + stream ID; output audio/webm;codecs=opus
- **Flow:** User clicks extension icon -> popup opens -> user clicks "Start streaming" -> getMediaStreamId -> create offscreen doc -> capture and send WebSocket chunks

### 4.2 File Structure

Create in `extension/`:

```
extension/
  manifest.json
  popup.html
  popup.js
  background.js (service worker)
  offscreen.html
  offscreen.js
  styles.css (optional, minimal)
```

### 4.3 manifest.json

- manifest_version: 3
- name: Browser to Sonos
- version: 0.1.0
- permissions: ["tabCapture", "activeTab", "storage", "offscreen", "tabs"]
- host_permissions: ["http://127.0.0.1/*", "http://localhost/*"]
- action: default_popup popup.html
- background: service_worker background.js

### 4.4 Popup UI

- "Start streaming" button (triggers tab capture + WebSocket send)
- "Stop streaming" button
- Device list (fetch from GET http://127.0.0.1:3000/api/devices)
- Checkboxes or multi-select for Sonos rooms
- "Stream to selected" to call POST /api/stream/start with deviceIds
- Status indicator (streaming / idle)

### 4.5 Tab Capture Flow (Chrome 116+)

1. User clicks "Start streaming" in popup (user gesture)
2. Popup sends message to service worker with user gesture context
3. Service worker gets active tab: chrome.tabs.query({ active: true, currentWindow: true })
4. Service worker calls chrome.tabCapture.getMediaStreamId({ targetTabId: tabId })
5. Service worker creates offscreen document with reason USER_MEDIA
6. Pass streamId to offscreen doc via message
7. Offscreen doc: navigator.mediaDevices.getUserMedia({ audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } } })
8. MediaRecorder with mimeType "audio/webm;codecs=opus", timeslice 1000
9. ondataavailable: send Blob to service worker via message; service worker forwards to WebSocket as binary
10. WebSocket connects to ws://127.0.0.1:8765 and sends binary Blobs

### 4.6 API Integration

- GET /api/devices -> display in popup
- POST /api/stream/start with { deviceIds: ["id1", "id2"] } -> after WebSocket is connected and streaming
- POST /api/stream/stop -> when user stops

### 4.7 Constraints

- No emojis or non-standard characters in code or UI text
- Handle WebSocket disconnect and reconnect
- Show clear error if companion server is not running

### 4.8 Implementation Order

1. Create manifest.json
2. Create popup.html and popup.js (minimal: Start/Stop buttons, status)
3. Create background.js (service worker: getMediaStreamId, offscreen creation, WebSocket)
4. Create offscreen.html and offscreen.js (getUserMedia, MediaRecorder, postMessage chunks)
5. Add device list and stream/start integration
6. Test: Load unpacked extension in chrome://extensions, open a tab with audio, click Start streaming

**Verification:**
- Extension loads without errors in chrome://extensions
- Clicking "Start streaming" connects WebSocket (check server logs for "WebSocket client connected")
- Companion server receives data (check server logs)
- Sonos can play if POST /api/stream/start is called with valid device IDs

---

## Phase 5: End-to-End Verification

**Objective:** Confirm the full pipeline works.

**Steps:**
1. Companion server running (Docker or npm run dev)
2. Chrome extension loaded (Load unpacked from extension/)
3. Open a browser tab playing audio (e.g., YouTube, Spotify Web)
4. Click extension icon, click "Start streaming"
5. Verify server logs: "WebSocket client connected"
6. In popup, select a Sonos device (if available) and start stream to Sonos
7. If Sonos is on network: audio should play on Sonos
8. Click "Stop streaming" and verify server logs disconnect

**Verification checklist:**
- [ ] Companion server starts without error
- [ ] Extension loads in Chrome
- [ ] WebSocket connects when Start streaming is clicked
- [ ] Server receives audio data (transcoder produces output)
- [ ] GET /api/devices returns devices (if Sonos on network)
- [ ] POST /api/stream/start routes to Sonos (if devices available)
- [ ] Stop streaming disconnects cleanly

---

## Phase 6: Document Any Blockers

If any phase fails:
- Describe the failure
- Suggest remediation
- Do not proceed to the next phase until the current one is resolved

---

## Summary of Deliverables

After all phases complete:
- companion-server/package-lock.json exists
- Companion server runs via `docker compose up` or `npm run dev`
- Git has develop branch; user can push to GitHub
- extension/ contains full Chrome extension (manifest, popup, background, offscreen)
- User can load extension, capture tab audio, and stream to Sonos (when server and Sonos are available)

---

**End of Prompt**

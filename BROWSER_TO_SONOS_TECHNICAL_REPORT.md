# Browser-to-Sonos Extension: Comprehensive Technical Analysis

**Document Version:** 1.0  
**Date:** February 26, 2025  
**Purpose:** Technical analysis for developing a Chrome/Edge/Chromium extension that streams browser audio output to Sonos speakers.

---

## Executive Summary

Streaming browser audio to Sonos speakers is technically feasible but requires a multi-component architecture. Sonos uses local UPnP/AV over HTTP for control and accepts audio via HTTP/HTTPS URLs in supported formats (MP3, AAC, FLAC, OGG, WMA). Browser extensions can capture tab audio via `chrome.tabCapture` or `getDisplayMedia`, but the captured stream (WebM/Opus) must be transcoded to MP3 or AAC and served over HTTP for Sonos to play. A companion local server (Node.js or similar) is required to perform transcoding and relay the stream.

---

## 1. Sonos Protocol and APIs

### 1.1 Main Protocols

| Protocol | Purpose | Port | Notes |
|----------|---------|------|-------|
| SSDP (Simple Service Discovery Protocol) | Device discovery | 1900 (UDP multicast) | Standard UPnP discovery |
| HTTP | Status, device info | 1400 | JSON endpoints for status |
| SOAP over HTTP | Service control | 1400 | UPnP AV services |
| HTTPS (REST) | Secure control (new) | 1443 | Not fully documented in community |

Sonos does not use WebSockets for control. All control is request-response over HTTP/SOAP.

### 1.2 Device Discovery

Discovery uses SSDP multicast. Send UDP packet to `239.255.255.250:1900`:

```
M-SEARCH * HTTP/1.1
HOST: 239.255.255.250:1900
MAN: ssdp:discover
MX: 1
ST: urn:schemas-upnp-org:device:ZonePlayer:1
```

Speakers respond with location URLs. Parse responses to obtain device IP addresses. Firewall must allow UDP 1900 and responses on 1901.

### 1.3 Control and Playback APIs

**AVTransport Service** (playback control)
- Control URL: `http://{ip}:1400/MediaRenderer/AVTransport/Control`
- Service type: `urn:schemas-upnp-org:service:AVTransport:1`
- Key actions: Play, Pause, Stop, Next, Previous, Seek, SetAVTransportURI, AddURIToQueue, GetPositionInfo, GetMediaInfo, GetTransportInfo

**RenderingControl Service** (volume)
- Control URL: `http://{ip}:1400/MediaRenderer/RenderingControl/Control`
- Key actions: SetVolume, GetVolume, SetMute, GetMute, SetBass, SetTreble

**ZoneGroupTopology Service** (groups)
- Control URL: `http://{ip}:1400/ZoneGroupTopology/Control`
- Key actions: GetZoneGroupState, GetZoneGroupAttributes

**GroupManagement Service**
- Key actions: AddMember, RemoveMember

### 1.4 SOAP Request Format

All SOAP requests use:
- Method: POST
- Header: `soapaction: "urn:schemas-upnp-org:service:{Service}:1#{Action}"`
- Header: `Content-Type: text/xml; charset="utf-8"`
- Body: XML envelope with action-specific parameters
- Booleans: 1 (true) or 0 (false)

### 1.5 Authentication and Security

- Local UPnP API (port 1400): No authentication. Devices are on the local network.
- Secure REST API (port 1443): Authentication required; less documented for third-party use.
- For browser extension use case: Local network access only. Extension needs `host_permissions` for `http://192.168.0.0/16/*` or similar to reach Sonos devices. CORS does not apply to extension background/service worker requests with host permissions.

### 1.6 Official vs Community APIs

| API | Type | Capabilities | Limitations |
|-----|------|--------------|--------------|
| Sonos Music API (SMAPI) | Official | Music service integration, getMediaURI | Requires service registration; for content providers |
| Sonos Control API | Official | JSON-based playback control | Cloud-based; different use case |
| UPnP/AV (local) | De facto standard | Full local control | Reverse-engineered; no official guarantee |
| node-sonos-http-api | Community | HTTP bridge, simple REST | Requires Node.js server; wraps UPnP |
| node-sonos-ts | Community | TypeScript library | Node.js only |
| SoCo | Community | Python library | Python only |

For a browser extension, the local UPnP API (port 1400) is the most practical. The extension can call Sonos directly if it has host permissions, or route through a local proxy.

---

## 2. Audio Streaming to Sonos

### 2.1 How Sonos Accepts Audio

Sonos plays audio by fetching it via HTTP GET from a URL. The flow:
1. Controller (app or API) calls SetAVTransportURI with a URL
2. Sonos player issues HTTP GET requests to that URL
3. Server responds with audio bytes (progressive stream or file)
4. Sonos buffers and plays

**Critical constraint:** The URL must be reachable by the Sonos player on the network. Sonos runs the HTTP client; the audio source runs the HTTP server. Therefore:
- `http://localhost:8000/stream.mp3` will NOT work (Sonos cannot reach localhost on the user's PC)
- `http://192.168.1.100:8000/stream.mp3` WILL work if 192.168.1.100 is the PC's LAN IP and the stream server binds to 0.0.0.0

### 2.2 Supported Formats and Codecs

| Format | Extensions | MIME Types | Transport |
|--------|------------|-------------|-----------|
| MP3 | .mp3 | audio/mpeg, audio/mp3 | HTTP, HTTPS |
| AAC | .m4a, .mp4, .aac | audio/mp4, audio/aac | HTTP, HTTPS |
| FLAC | .flac | audio/flac | HTTP, HTTPS |
| Ogg Vorbis | .ogg | application/ogg | HTTP, HTTPS |
| WMA | .asf, .wma | audio/wma | HTTP, HTTPS, MMS, RTSP |

Sonos also supports:
- HLS (HTTP Live Streaming) with M3U playlists
- Fragmented MP4
- Icecast2 ICY metadata for streams

Sonos does NOT support:
- WebM
- Opus in WebM container (Opus in OGG may work per some sources; verify)
- Raw PCM without container

### 2.3 URI Formats for SetAVTransportURI

- `x-rincon-mp3radio://https://example.com/stream.mp3` - Internet radio / stream URL
- Direct `https://example.com/track.mp3` - May work for some players; x-rincon-mp3radio is more reliable for streams
- `spotify:track:...` - Spotify (requires Sonos Spotify integration)
- `x-rincon-queue:...` - Queue reference

### 2.4 Streaming Methods

- **HTTP progressive:** Sonos sends GET, server streams response. Works for MP3, AAC, etc.
- **HLS:** M3U playlist with segments. Supported by Sonos.
- **Icecast:** Common for live streaming. Sonos supports ICY metadata (StreamTitle, icy-metaint, etc.).

For live browser audio capture, HTTP progressive (e.g., Icecast-style or simple HTTP stream) is the most straightforward.

### 2.5 Arbitrary URLs

Sonos can play arbitrary HTTP/HTTPS URLs that return supported audio. The URL does not need to be from a "music service." Custom radio stations, local streams, and file servers all work. The main requirement is that the Sonos player can resolve and connect to the URL.

---

## 3. Browser Extension Architecture

### 3.1 Audio Capture Options

| Method | API | Scope | Manifest V3 | Notes |
|-------|-----|-------|------------|-------|
| Tab capture | chrome.tabCapture | Single tab | Yes | Requires user gesture; tab must be active |
| Tab capture (background) | chrome.tabCapture.getMediaStreamId() + offscreen | Single tab | Yes (Chrome 116+) | Stream ID passed to offscreen doc; getUserMedia with stream ID |
| Screen/tab share | getDisplayMedia | Tab or screen | Yes | User picks tab/screen; system audio on Windows when sharing screen |
| System audio | getDisplayMedia (screen) | Entire system | Yes | Windows/ChromeOS when sharing entire screen |

**Recommended for browser audio:** `chrome.tabCapture.getMediaStreamId()` in service worker (after user click), then offscreen document with `getUserMedia({ audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } } })`.

### 3.2 MediaRecorder Output

- Chrome: `audio/webm;codecs=opus` (WebM container, Opus codec)
- Firefox: May use Ogg container for Opus
- Sonos: Does not support WebM/Opus directly

**Conclusion:** Transcoding from Opus/WebM to MP3 or AAC is required. This cannot be done in the browser alone; a native or Node.js process with FFmpeg or similar is needed.

### 3.3 Sending Audio to a Local Service

Options:
1. **WebSocket:** Extension captures MediaStream, uses MediaRecorder, sends Blobs via WebSocket to local server. Server transcodes and serves HTTP stream to Sonos.
2. **WebRTC:** Possible but adds complexity; not necessary for this use case.
3. **SharedArrayBuffer / postMessage:** Extension sends raw or encoded chunks to a local page or service worker; still needs a server component to expose HTTP to Sonos.

The extension cannot directly serve HTTP to Sonos because:
- Extensions run in the browser; they do not bind to network ports
- Sonos must connect to a URL; the extension cannot act as an HTTP server

### 3.4 Relevant Extension APIs

- `chrome.tabCapture` - Capture tab audio
- `chrome.runtime` - Messaging, offscreen documents
- `chrome.storage` - Persist settings (e.g., selected Sonos room)
- `chrome.offscreen` - Create offscreen document for MediaRecorder (Chrome 109+)
- Host permissions: `http://127.0.0.1/*`, `http://192.168.0.0/16/*`, `http://10.0.0.0/8/*` for local server and Sonos

### 3.5 Platform Constraints

- **Manifest V3:** Required for Chrome Web Store. Service workers replace background pages. Offscreen documents for long-running audio capture.
- **User gesture:** `getMediaStreamId()` requires a user gesture (e.g., extension icon click).
- **Sandboxing:** Extension pages are isolated. Communication with local server via fetch/WebSocket.
- **Local Network Access:** Chrome is tightening local network access. Extensions with explicit host_permissions for local IPs should continue to work.

---

## 4. Technical Integration Approach

### 4.1 Recommended Architecture

```
[Browser Tab] --> [Extension: tabCapture + MediaRecorder]
       |
       | WebSocket (Blobs: WebM/Opus)
       v
[Companion Server: Node.js]
       | - Receives WebSocket stream
       | - Transcodes to MP3 (FFmpeg or similar)
       | - Serves HTTP stream (e.g., Icecast-style or simple progressive)
       v
[Sonos Player] <-- HTTP GET stream URL (e.g., http://PC_IP:8000/stream.mp3)
```

**Components:**
1. **Chrome/Edge Extension:** UI (popup/options), tab capture, MediaRecorder, WebSocket client to local server, Sonos control (optional: discovery, play/pause via UPnP or node-sonos-http-api).
2. **Companion Server:** Node.js (or Python/Go) process that:
   - Listens for WebSocket connection from extension
   - Pipes received audio through transcoder (FFmpeg) to MP3
   - Serves HTTP stream on LAN (bind 0.0.0.0)
   - Optionally runs node-sonos-http-api for simpler Sonos control
3. **Sonos:** Receives stream URL, fetches via HTTP, plays.

### 4.2 Companion Server Requirements

- **Transcoding:** FFmpeg or similar to convert WebM/Opus to MP3. Example: `ffmpeg -i pipe:0 -f mp3 -acodec libmp3lame -b:a 128k pipe:1`
- **Streaming server:** Simple HTTP server that serves the transcoder output. Icecast or a minimal Node.js HTTP server.
- **Binding:** Must bind to 0.0.0.0 so Sonos (different device) can connect.
- **Discovery:** Server can discover Sonos via SSDP and provide room list to extension.
- **Port:** Fixed port (e.g., 8765 for WebSocket, 8000 for HTTP stream) or configurable.

### 4.3 Alternative: AirConnect-Style Bridge

AirConnect makes Sonos appear as AirPlay receivers. A browser could theoretically use AirPlay to send audio. However:
- AirPlay from browser is not standard; would require additional native/AirPlay client
- AirConnect runs on a separate device (e.g., Raspberry Pi)
- Adds another hop; more complex than direct HTTP stream

Not recommended as primary path.

### 4.4 Latency, Buffering, Reliability

- **Latency:** Expect 2-4 seconds end-to-end (capture -> encode -> transcode -> buffer -> play). Acceptable for music; not for video sync.
- **Buffering:** Sonos buffers several seconds. HTTP stream should maintain consistent bitrate.
- **Reliability:** If WebSocket drops, extension should reconnect. Server should handle reconnection gracefully.
- **Memory:** MediaRecorder chunks, WebSocket buffers, transcoder buffers. Keep chunk sizes reasonable (e.g., 1 second) to limit memory.

### 4.5 Cross-Platform Support

| Platform | Extension | Companion Server | Notes |
|----------|------------|------------------|-------|
| Windows | Chrome, Edge | Node.js, or packaged executable | FFmpeg must be available |
| macOS | Chrome, Edge | Node.js | Same |
| Linux | Chrome, Chromium | Node.js | Same |

The companion server could be:
- Installed via npm (user runs `npx browser-to-sonos-server`)
- Packaged as Electron app for easier distribution
- Bundled with FFmpeg for simplicity

---

## 5. Recommended Architecture Summary

**Minimal viable architecture:**

1. **Extension (Manifest V3):**
   - Popup: "Start streaming" button, room selector (from server)
   - Service worker: Handle getMediaStreamId on user click
   - Offscreen document: getUserMedia with stream ID, MediaRecorder, WebSocket to ws://127.0.0.1:8765
   - Optional: Fetch Sonos control API (via server proxy) for play/pause

2. **Companion Server (Node.js):**
   - WebSocket server on 127.0.0.1:8765
   - On connection: spawn FFmpeg to transcode WebM/Opus -> MP3
   - HTTP server on 0.0.0.0:8000 serving /stream.mp3 (progressive)
   - SSDP client to discover Sonos, return room list
   - Optional: Integrate node-sonos-http-api for SetAVTransportURI + Play

3. **Flow:**
   - User clicks "Stream to Sonos"
   - Extension captures tab, sends to server
   - Server transcodes and serves stream
   - Extension or server calls SetAVTransportURI with http://{PC_IP}:8000/stream.mp3, then Play
   - Sonos plays stream

---

## 6. Technical Risks and Unknowns

| Risk | Mitigation |
|------|-------------|
| Sonos firmware changes breaking UPnP | Use well-documented services; community APIs have been stable for years |
| MediaRecorder chunk boundaries | Use timeslice in MediaRecorder; handle partial frames at transcoder |
| FFmpeg latency | Tune buffer sizes; consider lower-latency transcoding options |
| Firewall blocking stream port | Document port requirements; consider UPnP port mapping (advanced) |
| CORS / mixed content | Extension uses host permissions; not subject to page CORS |
| Chrome deprecating tabCapture | Monitor Chrome changes; getDisplayMedia as fallback |
| Local Network Access restrictions | Extensions with host_permissions should be exempt; verify in Chrome 138+ |

### Unknowns

- Exact behavior of SetAVTransportURI with live HTTP streams (reconnection, seek)
- Whether Opus in Ogg container is supported by Sonos (documentation says OGG Vorbis; Opus may differ)
- Performance of real-time transcoding on low-end hardware

---

## 7. Suggested Next Steps

1. **Prototype companion server:** Node.js + WebSocket + FFmpeg + HTTP stream. Test with a static MP3 URL in Sonos first.
2. **Prototype extension:** Minimal tab capture + MediaRecorder + WebSocket send. Verify chunks reach server.
3. **Integrate:** Connect extension to server, server to Sonos. Measure latency and stability.
4. **Add Sonos discovery:** Implement or use SSDP to discover devices; allow user to pick room.
5. **Packaging:** Consider Electron or similar for "install and run" companion app.
6. **Edge/Chromium:** Same extension codebase; test on Edge and other Chromium browsers.

---

## 8. Source Materials

Research materials and references are stored in `source_research_materials/`:

- `sonos_communication_protocol.md` - SSDP, HTTP, SOAP overview
- `sonos_supported_audio_formats.md` - Codecs and formats
- `sonos_avtransport_setavtransporturi.md` - SetAVTransportURI details
- `references.md` - Full list of documentation and project links

---

*End of Technical Report*

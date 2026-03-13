# CLAUDE.md - Browser-to-Sonos Extensions

## Project Overview

Stream browser tab audio to Sonos, UniFi Play, and other local network speaker systems. Two components: a companion server (Node.js/TypeScript) and a Chrome/Edge extension (Manifest V3).

## Key Directories

| Directory | Purpose |
|-----------|---------|
| companion-server/ | Node.js server: WebSocket input, transcoder, HTTP stream, protocol adapters |
| companion-server/src/adapters/ | Protocol adapters (sonos/, unifi/) |
| extension/ | Chrome/Edge extension (popup, background service worker, offscreen capture) |
| source_research_materials/ | Protocol documentation and references |

## Architecture

```
Extension (popup.js -> background.js -> offscreen.js)
    --> WebSocket --> Companion Server --> Transcoder (FFmpeg: WebM/Opus -> MP3)
                                              --> HTTP Stream Server
                                              --> Sonos/UniFi adapters (UPnP SOAP)
```

## Development

- Companion server: `cd companion-server && npm run dev` (requires FFmpeg)
- Docker: `cd companion-server && docker compose up`
- Lint: `cd companion-server && npm run lint`
- Test: `cd companion-server && npm run test`

## Conventions

- No emojis or non-standard Unicode in code or docs (ASCII only)
- TypeScript strict mode for companion server
- Prefer streams over buffering entire payloads
- Protocol adapters implement the `DeviceAdapter` interface (discover, connect, play, pause, disconnect)
- Sonos uses UPnP/SOAP with `x-rincon-mp3radio://` URI scheme
- Extension uses offscreen document for tab audio capture via `chrome.tabCapture`

## References

- BROWSER_TO_SONOS_TECHNICAL_REPORT.md - Full Sonos protocol analysis
- source_research_materials/ - SOAP examples, supported formats, protocol docs
- soul.md - Project identity and constraints

# Browser-to-Sonos Extensions

Stream browser tab audio to Sonos, UniFi Play, and other speaker systems on your local network.

## Architecture

```
[Browser Extension] --WebSocket--> [Companion Server] --HTTP Stream--> [Sonos / UniFi Play]
                                       |
                                       +-- Transcoder (WebM/Opus -> MP3)
                                       +-- Protocol Adapters (Sonos UPnP, AirPlay)
```

## Prerequisites

- Docker and Docker Compose
- Node.js 20+ (for local development)
- FFmpeg (for transcoding; included in Docker image)

## Quick Start

```bash
cd companion-server
docker compose up
```

The server will start on:
- API: http://localhost:3000
- WebSocket: ws://localhost:8765
- HTTP stream: http://localhost:8000/stream.mp3

## Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| WS_PORT | 8765 | WebSocket port for extension audio input |
| HTTP_STREAM_PORT | 8000 | HTTP port for audio stream (Sonos fetches from here) |
| API_PORT | 3000 | REST API port |
| COMPANION_WS_TOKEN | (unset) | Shared secret the extension must send to open the audio WebSocket. If unset, a random per-install token is created in COMPANION_TOKEN_FILE |
| COMPANION_TOKEN_FILE | ~/.browser-to-sonos/ws-token | Where the generated token is stored (owner-only permissions) |
| COMPANION_ALLOWED_ORIGIN | (unset) | Comma-separated Origins allowed on the WebSocket, e.g. `chrome-extension://<extension-id>`. If unset, any `chrome-extension://` origin is accepted (the token is still required) |
| COMPANION_MAX_WS_CLIENTS | 2 | Maximum concurrent capture sockets (and FFmpeg processes) |

### Connecting the extension

The audio WebSocket listens on 127.0.0.1 only, so the extension and the companion server must run on the same computer. Each connection must carry the server token and come from an allowed extension Origin; otherwise it is rejected before FFmpeg is started.

1. Start the server and read the token from the token file (Docker: `docker compose exec companion-server cat /data/ws-token`).
2. Paste it into "Server token" in the extension popup. The popup also shows the extension origin to use for COMPANION_ALLOWED_ORIGIN.

## API Reference

| Endpoint | Method | Description |
|----------|--------|-------------|
| /api/devices | GET | List discovered Sonos and UniFi Play devices |
| /api/stream/start | POST | Start streaming to devices; body: `{ "deviceIds": ["id1", "id2"] }` |
| /api/stream/stop | POST | Stop streaming |
| /api/stream/status | GET | Current stream status and connected devices |

## Development

### Local (without Docker)

```bash
cd companion-server
npm install
npm run dev
```

Requires FFmpeg installed locally.

### Docker

```bash
# Development (with bind mount for hot reload)
docker compose up

# Production-like
docker compose -f docker-compose.prod.yml up
```

### Branch Strategy

- `main` - production-ready
- `develop` - integration
- `feature/*` - feature branches
- `fix/*` - bugfix branches

## Supported Speaker Systems

| System | Status | Protocol |
|--------|--------|----------|
| Sonos | Implemented | UPnP/AV, HTTP stream |
| UniFi Play | Scaffold | AirPlay (TODO) |

## Contributing

1. Create feature branch from `develop`
2. Implement and test locally with Docker
3. Open PR to `develop`
4. Release from `main` with tagged version (e.g., `v0.1.0`)

## Versioning

Semantic versioning (MAJOR.MINOR.PATCH). See CHANGELOG.md.

## References

- [BROWSER_TO_SONOS_TECHNICAL_REPORT.md](BROWSER_TO_SONOS_TECHNICAL_REPORT.md) - full protocol analysis
- [source_research_materials/](source_research_materials/) - protocol documentation

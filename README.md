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
- API: http://127.0.0.1:3000 (loopback only, requires the API token)
- WebSocket: ws://127.0.0.1:8765 (loopback only)
- HTTP stream: http://<LAN IP>:8000/stream.mp3 (all interfaces, so speakers can fetch it)

### API token

The control API requires a shared secret, `COMPANION_API_TOKEN`. Set it to a long random
value (for example in `companion-server/.env`, which is git-ignored) and paste the same value
into the "Companion API token" field in the extension popup. If it is not set, the server
generates a random token on each start and prints it to the console.

## Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| WS_PORT | 8765 | WebSocket port for extension audio input |
| HTTP_STREAM_PORT | 8000 | HTTP port for audio stream (Sonos fetches from here) |
| API_PORT | 3000 | REST API port |
| COMPANION_API_TOKEN | generated per run | Shared secret for the REST API |

## API Reference

Every request must send `Authorization: Bearer <COMPANION_API_TOKEN>`. Requests without
it receive 401. The API sends no CORS headers, so web pages cannot read or drive it.

| Endpoint | Method | Description |
|----------|--------|-------------|
| /api/health | GET | Server and FFmpeg status |
| /api/devices | GET | List discovered Sonos and UniFi Play devices |
| /api/stream/start | POST | Start streaming to devices; body: `{ "deviceIds": ["id1", "id2"] }` |
| /api/stream/stop | POST | Stop streaming |
| /api/stream/status | GET | Current stream status and connected devices |
| /api/debug/logs | GET | Recent debug log lines; optional `?tail=N` |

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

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
- HTTP stream: http://localhost:8000/stream/<token>.mp3 (the token is random, is handed only to the selected speakers, and is replaced each time streaming starts or stops; the startup token is printed to the server console as "Stream URL". Any other path returns 404)

## Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| WS_PORT | 8765 | WebSocket port for extension audio input |
| HTTP_STREAM_PORT | 8000 | HTTP port for audio stream (Sonos fetches from here) |
| API_PORT | 3000 | REST API port |

## API Reference

| Endpoint | Method | Description |
|----------|--------|-------------|
| /api/devices | GET | List discovered Sonos and UniFi Play devices |
| /api/stream/start | POST | Start streaming to devices; body: `{ "deviceIds": ["id1", "id2"] }`. Accepted only from this machine and not from web pages |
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

# AGENTS.md - Browser-to-Sonos Extensions

## Project Overview

This project streams browser tab audio to multiple speaker systems (Sonos, UniFi Play) on the local network. It consists of a companion server (Node.js/TypeScript) and a future Chrome/Edge extension.

## Key Directories

| Directory | Purpose |
|-----------|---------|
| companion-server/ | Node.js server: WebSocket input, transcoder, HTTP stream, protocol adapters |
| companion-server/src/adapters/ | Protocol adapters (sonos/, unifi/) |
| extension/ | Future Chrome/Edge extension (placeholder) |
| source_research_materials/ | Protocol documentation and references |

## When to Reference

- **BROWSER_TO_SONOS_TECHNICAL_REPORT.md** - Sonos protocol details, SetAVTransportURI, SSDP discovery, supported formats, architecture
- **source_research_materials/** - Sonos SOAP examples, supported audio formats, communication protocol
- **soul.md** - Project identity, constraints, scope
- **COMPOSER_STREAMING_FULL_DEBUG_PROMPT.md** - Comprehensive debug prompt for streaming + Sonos 402; covers extension and companion server
- **COMPOSER_AUDIO_QUALITY_PROMPT.md** - Audio quality, jitter, sync, dropouts, Sonos Play reliability; buffering and pipeline tuning

## Architecture Summary

```
Extension (future) --> WebSocket --> Companion Server --> Transcoder --> HTTP Stream
                                                              |
                                                              v
                                                    Sonos / UniFi Play adapters
```

## Development

- Run companion server: `cd companion-server && npm run dev` or `docker compose up`
- Sonos adapter is in companion-server/src/adapters/sonos/
- UniFi Play adapter scaffold in companion-server/src/adapters/unifi/

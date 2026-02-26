# Browser-to-Sonos Extensions - Project Soul

## Project Name

Browser-to-Sonos Extensions (multi-speaker companion server)

## Mission

Enable browser tab audio to stream to Sonos, UniFi Play, and other local network speaker systems simultaneously. Users should be able to route any browser tab's audio to one or more speaker systems on their LAN with minimal setup.

## Core Principles

- **Clean code:** Readable, well-structured, with clear separation of concerns
- **No emojis or non-standard characters:** Code and docs use ASCII only for portability
- **Memory-efficient implementations:** Optimize buffers, streams, and transcoding pipelines
- **Cross-platform support:** Windows, macOS, Linux via Docker and Node.js

## Technical Constraints

- Follow SDK and protocol documentation for each speaker system
- Prefer simple, maintainable solutions over complex ones
- Reference BROWSER_TO_SONOS_TECHNICAL_REPORT.md for Sonos protocol details
- Use source_research_materials/ for protocol references when implementing adapters

## Scope

- **Companion server:** Node.js/TypeScript, Docker-based development and deployment
- **Protocol adapters:** Pluggable architecture (Sonos first, UniFi Play second, extensible)
- **Chrome/Edge extension:** Future integration; companion server exposes REST and WebSocket APIs

## Boundaries

- Local network only; no cloud dependencies for core streaming
- No proprietary SDKs that require vendor approval for basic playback
- Keep dependencies minimal and well-documented

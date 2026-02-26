# Composer Setup Prompt: Browser-to-Multi-Speaker Companion Server

**Purpose:** Copy and paste this prompt into Composer to set up the complete development environment, rules, workflows, and companion server for the Browser-to-Sonos (and multi-speaker) project.

---

## Prompt (Copy Everything Below This Line)

---

You are setting up the Browser-to-Sonos Extensions project for development and deployment. This project streams browser tab audio to multiple speaker systems on the local network (Sonos, UniFi Play, and future protocols). Follow these instructions completely and in order.

### Phase 1: Project Identity and AI Guidance

**1.1 Create soul.md**

Create a `soul.md` file in the project root that defines the project's identity, goals, and constraints for AI assistance. Include:

- **Project name:** Browser-to-Sonos Extensions (multi-speaker companion server)
- **Mission:** Enable browser tab audio to stream to Sonos, UniFi Play, and other local network speaker systems simultaneously
- **Core principles:** Clean code, no emojis or non-standard characters, memory-efficient implementations, cross-platform support (Windows, macOS, Linux)
- **Technical constraints:** Follow SDK documentation for each protocol; prefer simple maintainable solutions over complex ones
- **Scope:** Companion server (Node.js/TypeScript), Docker-based development and deployment, Chrome/Edge extension integration

**1.2 Create Cursor Rules**

Create `.cursor/rules/` with the following MDC files:

- **general.mdc** (alwaysApply: true): Coding standards, no emojis, clean transferable code, memory optimization for ported code
- **companion-server.mdc** (globs: companion-server/**/*.ts, companion-server/**/*.js): Node.js/TypeScript conventions, Docker compatibility, protocol adapter patterns
- **sonos-adapter.mdc** (globs: companion-server/**/sonos/**): Sonos UPnP/AV patterns, SSDP discovery, SetAVTransportURI usage, SOAP request format
- **docker.mdc** (globs: **/Dockerfile*, **/docker-compose*): Multi-stage builds, minimal image size, health checks, volume mounts for development

**1.3 Create AGENTS.md**

Create `AGENTS.md` in project root with high-level project structure, key directories, and when to reference BROWSER_TO_SONOS_TECHNICAL_REPORT.md and source_research_materials/.

---

### Phase 2: GitHub Repository Setup

**2.1 Initialize Git and Repository Structure**

- Initialize git if not already initialized
- Create `.gitignore` for Node.js, Docker, IDE, OS files, and secrets
- Ensure no secrets, API keys, or credentials are committed

**2.2 Repository Structure**

```
/
  .cursor/
    rules/
      general.mdc
      companion-server.mdc
      sonos-adapter.mdc
      docker.mdc
  .github/
    workflows/
      ci.yml
      release.yml
  companion-server/
    src/
    Dockerfile
    docker-compose.yml
    package.json
  extension/
    (future Chrome extension)
  source_research_materials/
  soul.md
  AGENTS.md
  BROWSER_TO_SONOS_TECHNICAL_REPORT.md
  README.md
```

**2.3 Version Tracking**

- Use semantic versioning (MAJOR.MINOR.PATCH)
- Create `CHANGELOG.md` with Keep a Changelog format
- Add version field to package.json; ensure it is the single source of truth for releases

**2.4 Branch Strategy**

- `main` - production-ready code
- `develop` - integration branch for features
- `feature/*` - feature branches (e.g., feature/sonos-adapter)
- `fix/*` - bugfix branches

---

### Phase 3: Companion Server - Docker Development Environment

**3.1 Companion Server Requirements**

The companion server must:

1. Accept WebSocket connections from the browser extension (audio stream: WebM/Opus)
2. Transcode incoming audio to MP3 (or AAC) using FFmpeg
3. Serve HTTP stream(s) for speaker systems to fetch
4. Support multiple output protocol adapters (Sonos first, UniFi Play second)
5. Discover devices on the local network and allow simultaneous streaming to multiple selected devices
6. Run in Docker for consistent development and deployment

**3.2 Docker Setup**

Create:

- **Dockerfile** (multi-stage): Build stage for Node.js/TypeScript, runtime stage with FFmpeg, minimal base image (e.g., node:20-alpine with ffmpeg)
- **docker-compose.yml** for development:
  - Service: companion-server
  - Port mappings: WebSocket (e.g., 8765), HTTP stream (e.g., 8000)
  - Bind mounts for live code reload during development
  - Network mode: host (or bridge with proper port exposure) so server can discover and reach Sonos/UniFi on LAN
  - Environment variables for config (ports, log level)
- **docker-compose.prod.yml** for production deployment (no bind mounts, optimized)

**3.3 Development Workflow**

- `docker compose up` starts the server with hot-reload
- `docker compose -f docker-compose.prod.yml up` for production-like testing
- Document in README how to run locally without Docker for quick iteration

---

### Phase 4: Companion Server Implementation - Sonos First

**4.1 Sonos Adapter (Priority 1)**

Implement the Sonos protocol adapter first. Reference BROWSER_TO_SONOS_TECHNICAL_REPORT.md and source_research_materials/.

- **Discovery:** SSDP multicast (239.255.255.250:1900) to find Sonos devices; parse responses for IP and room names
- **Control:** SOAP over HTTP to AVTransport (SetAVTransportURI, Play, Pause, Stop) and RenderingControl (volume)
- **Streaming:** After transcoding, serve HTTP stream at a LAN-reachable URL (e.g., http://HOST_IP:8000/stream.mp3); call SetAVTransportURI with x-rincon-mp3radio://URL then Play
- **Multi-room:** Support selecting multiple Sonos rooms; use ZoneGroupTopology/GroupManagement to group or send SetAVTransportURI+Play to each coordinator

**4.2 Protocol Adapter Architecture**

Design a pluggable adapter pattern:

```
[WebSocket Input] --> [Transcoder: WebM/Opus -> MP3] --> [HTTP Stream Server]
                                                              |
                                                              v
                                                    [Output Adapters]
                                                              |
                                    +-------------------------+-------------------------+
                                    |                         |                         |
                              [Sonos Adapter]          [UniFi Play Adapter]      [Future Adapters]
```

- Each adapter implements: discover(), connect(streamUrl), play(), pause(), disconnect()
- Adapters receive the HTTP stream URL and handle protocol-specific commands
- Sonos adapter: uses UPnP SOAP
- UniFi Play adapter: uses AirPlay (research shairport-sync, node-airplay, or similar for sending; UniFi Play receives AirPlay)

**4.3 API Endpoints**

REST API for the extension and future UI:

- `GET /api/devices` - List discovered devices (Sonos, UniFi Play, etc.) with type and room name
- `POST /api/stream/start` - Start streaming; body: { deviceIds: string[] }
- `POST /api/stream/stop` - Stop streaming
- `GET /api/stream/status` - Current stream status and connected devices
- WebSocket at `ws://localhost:8765` for audio data from extension

---

### Phase 5: UniFi Play Support (Priority 2)

**5.1 Research and Implement**

UniFi Play (PowerAmp) supports AirPlay. Implement UniFi Play adapter by:

- Discovering AirPlay receivers on the network (UniFi Play devices advertise as AirPlay targets)
- Sending audio to AirPlay devices (use node library or spawn shairport-sync/raop-receiver in reverse, or a Node.js AirPlay sender)
- Document any limitations (e.g., AirPlay 2 vs AirPlay 1, sync requirements)

**5.2 Simultaneous Multi-System Output**

Ensure the architecture supports:

- One transcoded HTTP stream URL
- Sonos devices: all fetch same URL (native for Sonos)
- UniFi Play: receive via AirPlay from companion server (server acts as AirPlay sender to multiple receivers)
- All selected devices play the same audio at the same time; document sync limitations (network latency may cause slight drift)

---

### Phase 6: GitHub Actions and Automation

**6.1 CI Workflow (.github/workflows/ci.yml)**

- Trigger: push to main, develop; pull_request to main, develop
- Jobs:
  - Lint: ESLint/Prettier for companion-server
  - Test: Run unit tests (jest or vitest)
  - Build: Docker build companion-server image
  - (Optional) Security: npm audit, docker scan

**6.2 Release Workflow (.github/workflows/release.yml)**

- Trigger: push tag v*
- Jobs:
  - Build Docker image
  - Tag image with version
  - (Optional) Push to GitHub Container Registry or Docker Hub

**6.3 Pre-commit Hooks (Optional)**

- Add husky + lint-staged for lint-on-commit if desired

---

### Phase 7: Documentation and README

**7.1 README.md**

Include:

- Project overview and architecture diagram (ASCII or Mermaid)
- Prerequisites (Docker, Docker Compose)
- Quick start: `docker compose up`
- Configuration (environment variables)
- Development setup (local Node.js + Docker)
- API reference (endpoints)
- Supported speaker systems (Sonos, UniFi Play)
- Contributing and versioning

**7.2 Development Workflow Summary**

Document in README or CONTRIBUTING.md:

- Create feature branch from develop
- Implement and test locally with Docker
- Run CI locally before pushing
- Open PR to develop; merge after review
- Release from main with tagged version

---

### Phase 8: Deliverables Checklist

After completing all phases, ensure:

- [ ] soul.md exists and defines project identity
- [ ] .cursor/rules/ has all four MDC files
- [ ] AGENTS.md exists
- [ ] Git initialized with .gitignore
- [ ] companion-server/ has package.json, TypeScript config, Dockerfile, docker-compose.yml
- [ ] Sonos adapter implemented (discovery, SetAVTransportURI, Play, multi-room)
- [ ] Transcoder pipeline (WebSocket -> FFmpeg -> HTTP stream) works
- [ ] UniFi Play adapter scaffolded (discovery + AirPlay send; full implementation if feasible)
- [ ] REST API endpoints implemented
- [ ] .github/workflows/ci.yml and release.yml exist
- [ ] README.md is complete
- [ ] CHANGELOG.md exists with initial version

---

### Constraints and Best Practices

- No emojis or non-standard characters in code or docs
- Reference BROWSER_TO_SONOS_TECHNICAL_REPORT.md for Sonos protocol details
- Use source_research_materials/ for protocol references
- Memory optimizations for any ported or transcoding code
- Follow Node.js and Docker best practices
- Keep dependencies minimal and well-documented

---

**End of Prompt**

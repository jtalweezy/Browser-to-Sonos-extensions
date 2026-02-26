# Contributing

## Development Workflow

1. Create feature branch from `develop`: `git checkout develop && git pull && git checkout -b feature/your-feature`
2. Implement and test locally with Docker: `cd companion-server && docker compose up`
3. Run CI locally before pushing: `npm run lint && npm run test`
4. Open PR to `develop`
5. After review, merge to `develop`
6. Release: merge `develop` to `main`, tag with `v*` (e.g., `v0.1.0`)

## Code Standards

- No emojis or non-standard characters
- Follow patterns in soul.md and .cursor/rules/
- Reference BROWSER_TO_SONOS_TECHNICAL_REPORT.md for Sonos protocol details

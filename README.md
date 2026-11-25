# peer-dashboard

Local realtime monitoring dashboard for `~/.peer` multi-agent sessions (`codex`, `qoder`, `dst`, `opencode`, `pi`).

Zero external runtime dependencies (Node.js >= 20 built-in `http`, `fs`, `child_process`, `node:test`). Reads `~/.peer` directly as the single source of truth.

## Quick Start

```bash
npm start
# Open http://127.0.0.1:8788
```

Environment variables:
- `PORT` (default `8788`)
- `HOST` (default `127.0.0.1`)
- `PEER_HOME` (default `~/.peer`)
- `PEER_SH` (optional path to `peer.sh`, auto-discovered from `~/.agents/skills/peer/scripts/peer.sh` or `~/.gemini/config/skills/peer/scripts/peer.sh`)

## Tests

```bash
npm test
```

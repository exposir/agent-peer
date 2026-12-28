# peer-dashboard

Local realtime monitoring dashboard for `~/.peer` multi-agent sessions (`claude`, `codex`, `qoder`, `dst`, `opencode`, `pi`, `agy`).

Zero external runtime dependencies (Node.js >= 20 built-in `http`, `fs`, `child_process`, `node:test`). Reads `~/.peer` directly as the single source of truth.

The browser UI is an independent React 19 + TypeScript + Vite + Tailwind CSS v4
project in `web/`. It builds into `public/`, so the existing Node server,
Electron shell and packaging configs load the same frontend without contract
changes.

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

## macOS Desktop App

```bash
npm install
npm --prefix web install
npm run app
# npm run electron is an equivalent alias
```

The Electron main process reuses `src/server.mjs` and binds an embedded server to
`127.0.0.1:0`; the Web CLI still defaults to port `8788`. Closing the window hides
it to the menu bar. `Cmd+Q` or the tray menu's **退出** item stops the embedded
server and exits the app.

Pack a local unsigned arm64 app without writing to `/Applications`:

```bash
npm run electron:pack
# dist/mac-arm64/Peer Dashboard.app
```

Create `.dmg` and `.zip` distributables:

```bash
npm run electron:dist
```

Install the packed app to `/Applications/Peer Dashboard.app`:

```bash
./scripts/install-mac-app.sh
```

Desktop-only environment variables:
- `PEER_DASHBOARD_REFRESH_MS` (tray/Dock refresh interval, default `2500`)
- `PEER_DASHBOARD_SMOKE_EXIT_MS` (run a load/API smoke check, then exit `0`)
- `PEER_DASHBOARD_USER_DATA` (override Electron `userData`, useful for isolated smoke tests)

The tray title and Dock badge summarize running peers (`running`, `stalled`) and
active alerts (`stalled`, `deadlock`). Historical failures are kept in a
collapsed **最近失败（N）** submenu and never create a permanent badge. Topic rows
in the tray menu focus the app and select that topic directly.

## Web Frontend

```bash
npm --prefix web install
npm run dev:web
# In another terminal: npm start
# Vite: http://127.0.0.1:5179, proxying /api to 127.0.0.1:8788
```

Production build:

```bash
npm run build:web
# web/ -> public/, using base="./" and emptyOutDir
```

The Kanban UI uses shadcn/ui Nova-style tokens, Lucide icons, Motion, dnd-kit,
React Resizable Panels and Zustand. Theme, view, column order, pinned topics and
manual ordering persist locally. Cross-status drags never mutate peer facts;
only Pinned membership and visual ordering are user-controlled.

## Tests

```bash
npm test
# Builds web, runs Node backend/Electron/artifact guards, then TypeScript + Vitest
```

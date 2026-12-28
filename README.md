# agent-peer

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

Unified product repository for `peer` — multi-agent persistent orchestration engine (pure-Go zero-CGO single binary `peer-bin`) and realtime monitoring & interactive control-plane desktop/web dashboard (`dashboard/`).

Skill contract & thin Bash shim live in `repos/harness/skills/peer`.

## Architecture & Capabilities

- **Go Orchestration Core (`cmd/peer` & `internal/{store,board,proc,adapter,gitwt,cmd}`)**
  - Pure-Go SQLite WAL shared blackboard (`modernc.org/sqlite`) with atomic task pool, `--after` DAG task dependencies, and JSONL/JSON mirror projection.
  - Bounded 3-tier nested branching (`PEER_MAX_DEPTH=3`), bottom-up multi-level `merge`, and isolated Git worktree lifecycle (`internal/gitwt`).
  - `setsid` + FD-marker orphan-free process reaper (`internal/proc`) with active soft-timeout log-activity re-check and shorter tracking timers.
  - 7 persistent CLI adapters (`claude`, `codex`, `qoder`, `dst`, `opencode`, `pi`, `agy`) with quota fallback & pure-Go 16-worker parallel repository scanning.
- **Realtime Dashboard & Interactive Control Plane (`dashboard/`)**
  - Electron macOS ASAR-packaged & signed desktop app + embedded local-only Node.js HTTP/SSE server (`127.0.0.1:8788`).
  - Incremental delta SSE (`/api/events?mode=patch`), cold-start disk index (`overview-index-v2.json`), zero-fork `kill(pid,0)+lstart` process probe, and background Magpie AI topic summarizer.
  - Three synchronized views (**Board**, **Tree**, **Infinite Orchestration Canvas**) + Feishu-style infinite drill-down **Inspector** with interactive Control Plane (**message composer `ask`**, **1-click timeout/interrupt resume**, **branch `merge`**, **branch `drop`**, **deadlock clear**, **stop round**, **kill child**, **GC**).
- **Governance & Hard Gates (`AGENTS.md` + `dashboard/tests/architecture-geb.test.mjs`)**
  - Enforces `≤ 800` lines per non-test business file, zero lint/type bypasses, zero circular JS/TS imports, and full GEB L1/L2/L3 fractal documentation isomorphism.

## Build & Test

```bash
make build           # build & sign bin/peer-bin
make test            # Go vet + race tests + Shackles/GEB gate + Dashboard Node & Web tests
make test-blackbox   # 464 black-box CLI + orphan-reaping assertions
cd dashboard && npm run test:e2e      # 17 real Electron Chromium E2E scenarios
cd dashboard && npm run electron:pack # build macOS arm64 ASAR desktop bundle
```

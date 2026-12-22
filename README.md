# agent-peer

Unified product repository for `peer` — multi-agent persistent orchestration engine (pure-Go zero-CGO single binary `peer-bin`), 462 black-box regression tests, and realtime monitoring dashboard (`dashboard/`).

Skill contract & thin 41-line Bash shim live in `repos/harness/skills/peer`.

## Layout

- `cmd/peer` & `internal/{store,board,proc,adapter,gitwt,cmd}` — Go single binary (`modernc.org/sqlite` WAL blackboard, atomic task pool, `setsid` + FD-marker orphan reaper, 6 CLI adapters, managed git worktrees, `discuss --async` worker pool)
- `scripts/build.sh` — atomic macOS Apple-Development-signed / Linux Go binary build
- `scripts/peer-shim.sh` — thin Bash shim template (with automatic first-run compile fallback)
- `tests/{peer.test.sh,orphan.test.sh}` — 462 black-box CLI & orphan-reaping tests
- `dashboard/` — Electron + React + Node realtime `~/.peer` monitoring & operations dashboard

## Build & Test

```bash
make build           # build bin/peer-bin
make test            # Go vet + race tests + Dashboard Node & Web tests
make test-blackbox   # full 462 black-box CLI + orphan tests
```

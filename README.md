# agent-peer

Pure-Go single-binary rewrite of `peer` (`peer.sh` + `board.py`) with 100% `~/.peer` disk-format, CLI, exit-code (`0/1/2/3/4/5/10/143`), and `peer-dashboard` compatibility.

## Architecture

- `cmd/peer` — CLI entrypoint
- `internal/store` — config, `~/.agent-peer` migration, host detection, topic metadata/transcript/state, atomic `flock`-guarded lock manager
- `internal/board` — `modernc.org/sqlite` (zero-CGO) WAL shared board + atomic task pool + `flock`-protected `board.jsonl`/`tasks.json` mirrors
- `internal/proc` — `setsid` session isolation, `PEER_ROUND` token + macOS marker FD / Linux `/proc` orphan reaping with PID-reuse guard, `--offline` sandbox, quota/ANSI parsing
- `internal/adapter` — 6 CLI adapters (`claude`, `codex` with multi-level fallback chain + 429 stall watcher, `qoder`, `dst`, `opencode`, `pi`)
- `internal/gitwt` — managed git worktree lifecycle, branch-locked `merge --land`, `--protect` path guard, diff extractor
- `internal/cmd` — all 22 CLI subcommands + `discuss --async` straggler-free goroutine worker pool + `--agent-order`

## Build & Test

```bash
go test -race ./...
bash scripts/build.sh bin/peer-bin
```

On macOS, `scripts/build.sh` builds with `-ldflags="-s -w"`, atomically replaces the target binary (avoiding arm64 vnode signature-cache SIGKILL), and signs with the local Apple Development identity when available.

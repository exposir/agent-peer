# peer-dashboard Interface & Architecture Spec

Single source of truth for the `dashboard/` Node/Electron backend (`src/`, `electron/`, `bin/`) and React/TypeScript frontend (`web/src/` → compiled to `public/`).

## Core Invariants
- Node.js >= 20 ESM (`"type": "module"`), **zero npm runtime dependencies** in the server process (`node:http`, `node:fs`, `node:sqlite`).
- Default bind `127.0.0.1:8788` (loopback-only); strict local-only CSP (`default-src 'self'`, zero external CDN assets).
- All `POST /api/*` ops endpoints require header `X-Requested-With: peer-dashboard` (returns `403` otherwise) to block cross-origin CSRF.
- Strict topic/file validation: topic matches `/^[A-Za-z0-9._-]+$/` (not `.` or `..`), raw filename matches `/^[A-Za-z0-9._-]+$/`.

## `~/.peer` On-Disk Schema
- `$PEER_HOME/config`: `key=value` runtime defaults (`claude_model`, `codex_model`, `codex_fallback_model`, etc.).
- `$PEER_HOME/current/<scope>/{<agent>, .last, .topics, .anchor}`: per-host/scope active topic pointers and registered scope topic lists.
- `$PEER_HOME/res/<name>/{pid, owner, topic}`: global exclusive resource mutexes (`deploy`, `phone`, `mac-gpu`).
- `$PEER_HOME/rounds/<token>`: active round FD marker files for orphan-free process group reaping.
- `$PEER_HOME/cache/summaries/<topic>.json`: fingerprint-keyed AI title & summary cache (`TopicSummarizer`).
- `$PEER_HOME/cache/overview-index-v2.json`: mtime-validated cold-start overview summary index.
- `$PEER_HOME/topics/<topic>/`:
  - `meta`, `parent`, `branches`, `merged`, `closed`, `task`, `plan.md`, `transcript.md`, `worktree`
  - `state.json`: atomic topic snapshot (`status`, `last_rc`, `turns`, `goal`, `summary`, `merged_at`, `closed_at`, `usage`, `worktree`, `branch`, `base_sha`)
  - `board.db`: SQLite WAL blackboard (`posts` + `tasks` with `depends_on` DAG dependencies, `verify_cmd`, `verify_cwd`), mirrored to `board.jsonl` & `tasks.json`
  - `usage.jsonl`: per-turn token, cache, cost USD, and duration records
  - `lock/{pid, owner, info, round}`: live round lock (`info` carries `phase=starting|queue_resources|running|timeout_tracking|finalizing`)
  - `raw/00N-<agent>.log`, `.answer`, `.err`, `.quota`

## Status & Failure Classification
- Status priority: `deadlock > stalled > running > merged/closed > failed > unmerged > idle`.
- `lock/` liveness is verified via zero-fork `kill(pid, 0)` + cached `ps lstart` fingerprint (catching PID reuse and zombies); dead owner PID or aged (`>= 60s`) ownerless lock classifies as `deadlock`.
- Completed `last_rc === 0` with non-empty `.answer` is immune to non-fatal stderr warnings.
- Failed rounds classify `failureReason` into:
  - `"timeout"`: exit code `124`/`5` or timeout marker (amber `超时`)
  - `"quota"`: rate-limit / quota exhaustion (amber `限流`)
  - `"interrupted"`: `SIGINT`/`SIGTERM` manual stop (neutral `已中断`)
  - `"error"`: genuine execution failure (red `失败`)

## HTTP & SSE Endpoints

### Query & Streaming Endpoints
- `GET /api/overview` → full `Overview` snapshot (`revision`, `generatedAt`, `concurrency`, `config`, `stats`, `locks`, `scopes`, `topics` with inline `latestEvent`, `displayTitle`, `displaySummary`, `failureReason`, `boardSummary`).
- `GET /api/events?mode=patch` (and legacy `/api/stream`, `/api/events`) → SSE stream emitting initial `event: overview` (`id: <rev>`) followed by compact delta `event: patch` frames (`upserts`, `removed`, and changed-only metadata).
- `GET /api/topics/:topic` → `TopicDetail` (`topic`, `task`, `plan`, `turns`, `rounds`, `boardEntries`, `boardTasks` with `dependsOn`).
- `GET /api/topics/:topic/orchestration` → `OrchestrationPayload` (`mode`, 4 `stages`, `metrics`, `nodes`, `edges`, `timeline`, `boardTicks`, `board`, `plan`, `artifacts`).
- `GET /api/topics/:topic/raw/:file?mode=parsed|raw&limit=400` → parsed `RawEvent[]` + `rawTail` + complete-line byte `offset`.
- `GET /api/topics/:topic/stream?file=<logFile>` → per-topic live log SSE (`snapshot` / `append` / `reset`).
- `POST /api/summaries/ensure` (body `{ topics: string[], force?: boolean }`) → enqueues background AI title/summary generation for stale topics.

### Interactive Control-Plane & Ops Endpoints (`X-Requested-With: peer-dashboard`)
- `POST /api/ops/ask` (body `{ topic, message, model?, wait? }`) → dispatches a new persistent turn (`peer-bin ask <topic>`) detached in background, feeding `message` via stdin and transitioning the topic to live `running` over SSE.
- `POST /api/ops/merge` (body `{ topic, unmerged?, land?, cleanup? }`) → archives/merges a completed branch (`peer-bin merge <topic> --no-ask`) or all unmerged branches of a root topic (`peer-bin merge --unmerged --from <topic> --no-ask`), optionally landing & cleaning managed Git worktrees.
- `POST /api/ops/drop` (body `{ topic, force? }`) → closes an unwanted branch and recycles its managed Git worktree (`peer-bin drop <topic>`).
- `POST /api/ops/clear-deadlock` (body `{ topic }` or `{ topics: string[] }`) → verifies stale lock state (refusing live rounds) and removes stale `lock/` + round marker.
- `POST /api/ops/stop-round` (body `{ topic }`) → verifies lock PID belongs to `peer-bin`/`peer.sh` for `topic` and sends `SIGTERM`.
- `POST /api/ops/kill-child` (body `{ topic, pid }`) → verifies `pid` is an active descendant child of `topic`'s round and sends `SIGTERM`.
- `GET /api/ops/gc` / `POST /api/ops/gc` (body `{ confirm: true }`) → previews or executes `peer-bin gc [--yes]`.

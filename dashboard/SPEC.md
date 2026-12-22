# peer-dashboard Interface & Architecture Spec

Single source of truth for parallel backend (`src/`, `bin/`) and frontend (`public/`) implementation.

## Constraints
- Node.js >= 20 ESM (`"type": "module"`), **zero npm runtime dependencies**.
- Read-only against `~/.peer` except explicit user-confirmed ops (`POST /api/ops/*`).
- Default bind `127.0.0.1:8788`.
- All `POST` endpoints MUST require header `X-Requested-With: peer-dashboard` (returns `403` otherwise) to block cross-origin CSRF.
- Strict topic/file validation: topic matches `/^[A-Za-z0-9._-]+$/` (not `.` or `..`), raw filename matches `/^[A-Za-z0-9._-]+$/` (no `/`, no `..`).

## `~/.peer` On-Disk Schema
- `$PEER_HOME/config`: `key=value` lines (e.g. `codex_model=...`, `codex_fallback_model=...`).
- `$PEER_HOME/current/<scope>/<agent>`: file whose trimmed text is the current topic name; `.last` has last agent; `.topics` lists topics in scope.
- `$PEER_HOME/res/<name>/{pid, topic}`: global exclusive mutex locks (`deploy`, `phone`, `mac-gpu`).
- `$PEER_HOME/rounds/<token>`: macOS marker file for active round FD tracking.
- `$PEER_HOME/topics/<topic>/`:
  - `meta`: `agent=`, `session=`, `cwd=`, `created=`
  - `parent`: parent topic name (if branch)
  - `branches`: newline-separated branch names (if main topic)
  - `merged`: merge timestamp (if branch merged)
  - `closed`: close timestamp (if closed)
  - `state.json`: optional topic state (`project`, `status`, `goal`, `summary`, `merged_at`, `closed_at`, `usage`, `worktree`, `branch`)
  - `task`: branch task summary
  - `plan.md`: optional orchestration plan markdown
  - `transcript.md`: conversation log (`## <timestamp> · <who>` followed by `> ` blockquoted lines)
  - `board.db`: shared SQLite WAL board (`posts` + `tasks` tables; full untruncated bodies, `verify_cmd`/`verify_cwd`)
  - `board.jsonl`, `tasks.json`: mirror fallback when `board.db` is absent/unreadable
  - `usage.jsonl`: one JSON usage record per turn (`turn`, `time`, `agent`, `model`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `cost_usd`, `duration_ms`)
  - `discuss-*.md`, `spawn-*.md`: archived orchestration reports
  - `lock/{pid, info, round}`: present while running (`info` has `agent=`, `cwd=`, `timeout=`, `uses=`; `round` has `sid=`, `token=`)
  - `raw/00N-<agent>.log`, `.answer`, `.err`, `.quota`

## HTTP API Contract

### Topic Optionality, Lock Validation & Status Priority
- `meta` is **optional** (absent on Turn-1 running topics and shell topics). When missing, set `metaMissing: true`, derive `agent` from `lock/info` or latest `raw/00N-<agent>.log` filename, derive `cwd` from `lock/info`, and return `null` for unknown `agent`/`session`/`cwd`/`created`/`repoName`. Frontend MUST handle `null` gracefully.
- A `lock/` directory does NOT automatically mean `running`:
  - Check `lock/pid` is alive, non-zombie (`stat` does not start with `Z`), and its command line matches `peer.sh` (or `bash`/`sh` running `peer.sh`).
  - If `lock/` exists and PID is dead (or `lock/pid` missing & `lock/` mtime > 60s), classify as `deadlock` (`running: null`, `deadlock: { pid, lockAgeSec }`).
  - Only when lock PID is genuinely alive does `running` populate.
- `stalled` threshold: `STALLED_THRESHOLD_SEC = 300` (5 minutes since latest log mtime while lock PID is alive).
- Strict status priority: `deadlock > stalled > running > failed > merged > unmerged > idle` (note `stalled` is a running round whose `lastLogAgeSec >= 300`, so `running` object is populated for both `running` and `stalled`, and `concurrency.running` counts both).

### `GET /api/overview`
Returns JSON:
```json
{
  "generatedAt": "2026-11-25T18:30:00.000Z",
  "peerHome": "/Users/expo/.peer",
  "concurrency": { "running": 2, "limit": 10 },
  "config": { "codex_model": "codex/gpt-6.2-sol#high", "codex_fallback_model": "group/deepseek-flash-max-1m#max" },
  "stats": {
    "totalTopics": 30,
    "running": 2,
    "stalled": 0,
    "deadlocks": 0,
    "unmergedBranches": 3,
    "quotaFallbacks": 1,
    "byAgent": { "codex": 20, "qoder": 8, "dst": 2 }
  },
  "locks": [
    { "resource": "deploy", "pid": 12345, "alive": true, "topic": "codex-..." }
  ],
  "scopes": [
    { "scope": "default", "lastAgent": "codex", "current": { "codex": "topic-name" } }
  ],
  "topics": [
    {
      "name": "codex-...",
      "metaMissing": false,
      "agent": "codex",
      "session": "01a2...",
      "cwd": "/Users/expo/ai-home/repos/yike",
      "repoName": "yike",
      "created": "2026-11-25 17:43:23 CST",
      "updatedAt": "2026-11-25T10:24:00.000Z",
      "turns": 2,
      "parent": null,
      "branches": ["codex-....b1-fix"],
      "merged": null,
      "mergedAt": null,
      "closedAt": null,
      "hasPlan": false,
      "hasBoard": true,
      "boardSummary": { "posts": 6, "tasksTotal": 0, "tasksDone": 0, "converged": false },
      "quotaFallbackCount": 1,
      "status": "deadlock | stalled | running | failed | merged | unmerged | idle",
      "deadlock": null,
      "running": {
        "pid": 14355,
        "alive": true,
        "elapsedSec": 120,
        "timeoutSec": 1800,
        "uses": [],
        "lastLogAgeSec": 4,
        "stalled": false,
        "latestLogFile": "002-codex.log",
        "sid": 14360,
        "token": "14355-...",
        "children": [
          { "pid": 14370, "stat": "S", "etime": "01:12", "command": "node ..." }
        ]
      }
    }
  ]
}
```

### `GET /api/topics/:topic`
- `boardEntries` / `boardTasks` prefer `<boardRoot>/board.db` (read-only `node:sqlite`, full bodies, tasks include `verifyCmd`/`verifyCwd`); when `board.db` is missing or unreadable they fall back to `board.jsonl` + `tasks.json` (`fullLen`/`replyTo`/`taskId` preserved from the mirror).
- `boardSummary` in overview is computed without opening SQLite (mirror files only, cached by path + mtime + size); `boardSummary.converged` is true when a `converge` post exists or every task is `done`/`proved`.
- `mergedAt`/`closedAt` come from the `merged`/`closed` marker files or `state.json.merged_at`/`closed_at` (raw strings).

Returns JSON:
```json
{
  "topic": { "...same summary fields as overview item..." },
  "task": "optional branch task text or null",
  "plan": {
    "raw": "...",
    "nodes": [{ "node": "n1", "task": "...", "agent": "codex", "deps": "-", "rw": "r", "status": "完成" }],
    "decisions": ["18:30 ..."]
  },
  "turns": [
    { "index": 1, "timestamp": "2026-11-25 17:43:23 CST", "who": "agy → codex", "body": "..." }
  ],
  "rounds": [
    {
      "round": 1,
      "agent": "codex",
      "logFile": "001-codex.log",
      "logBytes": 12345,
      "mtime": "2026-11-25T09:42:00.000Z",
      "hasAnswer": true,
      "hasError": false,
      "hasQuotaFallback": true,
      "quotaFile": "001-codex.log.quota",
      "errPreview": ""
    }
  ]
}
```

### `GET /api/topics/:topic/orchestration`
Aggregates the requested topic and its whole branch family (walk `parent` up to depth 8 to `rootTopic`, then collect all descendants) into one visualization payload (`404 TOPIC_NOT_FOUND` when the topic is missing). Returns JSON:
```json
{
  "generatedAt": "2026-12-22T12:00:00.000Z",
  "requestedTopic": "discuss-x.b1-a",
  "rootTopic": "discuss-x",
  "mode": "discuss_async | discuss | spawn | fork | plan | solo",
  "goal": "...",
  "summaryText": "...",
  "stages": [
    { "key": "dispatch | execute | board | converge", "label": "...", "status": "done | active | warning | error | idle", "detail": "..." }
  ],
  "metrics": {
    "nodeCount": 4, "branchCount": 3, "runningCount": 1, "failedCount": 0,
    "mergedCount": 1, "peakConcurrency": 2, "wallDurationMs": 60000,
    "medianBranchDurationMs": 65000, "postsCount": 5, "tasksTotal": 4,
    "tasksDone": 1, "converged": true, "usage": { "turns": 2, "totalTokens": 180, "costUsd": 0.03, "...": "same keys as stats.usage | null" }
  },
  "timeWindow": { "startMs": 0, "endMs": 60000, "durationMs": 60000 },
  "nodes": [
    {
      "name": "...", "label": "...", "parent": null, "role": "root | branch",
      "agent": "claude", "model": "opus", "status": "running", "peerState": null,
      "goal": "...", "task": null, "summary": "...", "turns": 1,
      "durationMs": 120000, "startAt": "ISO | null", "endAt": "ISO | null", "updatedAt": "ISO",
      "worktreeBranch": "...", "mergedAt": null, "closedAt": null, "quotaFallbackCount": 0,
      "isRunning": true, "runningElapsedSec": 120, "usage": { "...": "UsageStats | null" },
      "taskIds": [2], "postCount": 2, "hasError": false
    }
  ],
  "edges": [{ "id": "dispatch:root->branch", "from": "...", "to": "...", "kind": "dispatch | board_post | board_task | converge | merge | plan_dep", "label": "...", "active": false }],
  "timeline": [
    {
      "id": "...", "topic": "...", "label": "...", "round": 1,
      "agent": "claude", "model": "opus", "startMs": 0, "endMs": 5000, "durationMs": 5000,
      "status": "running | done | error | fallback", "tokens": 120, "costUsd": 0.01,
      "logFile": "001-claude.log", "estimated": false
    }
  ],
  "boardTicks": [{ "seq": 1, "timeMs": 0, "time": "...", "topic": "...", "author": "agy", "kind": "fork", "taskId": null, "replyTo": null, "preview": "..." }],
  "board": { "source": "sqlite | mirror | none", "head": 5, "counts": { "open": 0, "claimed": 1, "proved": 1, "refuted": 0, "split": 1, "done": 0 }, "posts": [], "tasks": [] },
  "plan": { "raw": "...", "nodes": [], "decisions": [] },
  "artifacts": [{ "name": "discuss-20261222-200500.md", "bytes": 1024, "mtime": "ISO" }]
}
```
- `mode` priority: tasks/`--async`/`task split` → `discuss_async`; posts or `discuss-*` → `discuss`; `spawn-*` → `spawn`; plan nodes → `plan`; branches → `fork`; else `solo`.
- Timeline spans prefer per-topic `usage.jsonl` (`endMs = time`, `startMs = endMs - duration_ms`, `estimated: false`); otherwise fall back to `raw/00N-*.log` birth/mtime or `transcript.md` timestamps (`estimated: true`, min 1000ms). Running/stalled nodes append an active span (`now - elapsedSec*1000` → `now`, `status: "running"`).
- `peakConcurrency` sweeps timeline intervals counting distinct topics; `medianBranchDurationMs` is the median branch wall duration; `converged` is a converge post or every branch merged/closed/verified.
- Edge rules: `dispatch` parent→branch; `board_task` root/parent-owner→task owner (`active` when claimed); `board_post` reply chains between branch nodes (and non-root task-linked posts); `merge`/`converge` branch→root; `plan_dep` plan dependency node→node.

### `GET /api/topics/:topic/raw/:file?mode=parsed|raw&limit=400`
Returns JSON (`limit` caps returned `events` to the last N events without affecting byte `offset`):
```json
{
  "topic": "...",
  "file": "002-codex.log",
  "offset": 170946,
  "bytes": 170946,
  "truncated": false,
  "events": [
    { "seq": 1, "kind": "session | thinking | tool_use | tool_result | text | error | usage | status | raw", "title": "...", "detail": "..." }
  ],
  "rawTail": "..."
}
```

### `GET /api/stream` and `GET /api/events` (SSE alias)
- `Content-Type: text/event-stream`
- Emits `event: overview` with JSON payload of `GET /api/overview` on connect and every 2000ms (or when changed), plus `: ping` heartbeat every 15s.

### `GET /api/topics/:topic/stream?file=<logFile>` (SSE)
- Emits `event: snapshot` initially (with `id: <file>:<offset>`, same shape as `GET /api/topics/:topic/raw/:file?mode=parsed&limit=400`).
- Polls file growth every 1000ms, reading only complete newline-terminated UTF-8 chunks (buffering incomplete trailing lines/bytes across polls).
- When new bytes arrive, emits `event: append` with `id: <file>:<nextOffset>` and JSON payload:
  ```json
  { "file": "002-codex.log", "fromOffset": 73231, "nextOffset": 74108, "bytes": 74108, "events": [], "rawChunk": "...", "reset": false }
  ```
- If the file shrinks (truncated) or rotates, emits `event: reset` followed by a fresh `event: snapshot` so the frontend clears and rebuilds cleanly.

### Ops Endpoints (require `X-Requested-With: peer-dashboard` on POST)
- `GET /api/ops/gc` → runs `peer.sh gc` (read-only preview) and returns `{ ok, exitCode, output }`.
- `POST /api/ops/gc` (body `{ confirm: true }`) → runs `peer.sh gc --yes` and returns `{ ok, exitCode, output }`.
- `POST /api/ops/stop-round` (body `{ topic }`) → validates active lock PID belongs to a `peer.sh` process for that topic, sends `SIGTERM`, returns `{ ok, pid, message }`.
- `POST /api/ops/kill-child` (body `{ topic, pid }`) → validates `pid` is currently in the topic's active round child list (and is NOT the `peer.sh` lock PID or session leader itself if avoidable, or specifically listed in `running.children`), sends `SIGTERM`, returns `{ ok, pid, message }`.

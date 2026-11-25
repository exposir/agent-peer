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
  - `task`: branch task summary
  - `plan.md`: optional orchestration plan markdown
  - `transcript.md`: conversation log (`## <timestamp> · <who>` followed by `> ` blockquoted lines)
  - `lock/{pid, info, round}`: present while running (`info` has `agent=`, `cwd=`, `timeout=`, `uses=`; `round` has `sid=`, `token=`)
  - `raw/00N-<agent>.log`, `.answer`, `.err`, `.quota`

## HTTP API Contract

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
      "hasPlan": false,
      "quotaFallbackCount": 1,
      "status": "running | stalled | deadlock | failed | merged | unmerged | idle",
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

### `GET /api/topics/:topic/raw/:file?mode=parsed|raw&limit=400`
Returns JSON:
```json
{
  "topic": "...",
  "file": "002-codex.log",
  "bytes": 170946,
  "truncated": false,
  "events": [
    { "seq": 1, "kind": "session | thinking | tool_use | tool_result | text | error | usage | status | raw", "title": "...", "detail": "..." }
  ],
  "rawTail": "..."
}
```

### `GET /api/stream` (SSE)
- `Content-Type: text/event-stream`
- Emits `event: overview` with JSON payload of `GET /api/overview` on connect and every 2000ms (or when changed), plus `: ping` heartbeat every 15s.

### `GET /api/topics/:topic/stream?file=<logFile>` (SSE)
- Emits `event: snapshot` initially (same shape as `GET /api/topics/:topic/raw/:file?mode=parsed&limit=400`), then polls/watches file growth every 1000ms and emits `event: append` with `{ bytes, events, rawChunk }` when new bytes arrive.

### Ops Endpoints (require `X-Requested-With: peer-dashboard` on POST)
- `GET /api/ops/gc` → runs `peer.sh gc` (read-only preview) and returns `{ ok, exitCode, output }`.
- `POST /api/ops/gc` (body `{ confirm: true }`) → runs `peer.sh gc --yes` and returns `{ ok, exitCode, output }`.
- `POST /api/ops/stop-round` (body `{ topic }`) → validates active lock PID belongs to a `peer.sh` process for that topic, sends `SIGTERM`, returns `{ ok, pid, message }`.
- `POST /api/ops/kill-child` (body `{ topic, pid }`) → validates `pid` is currently in the topic's active round child list (and is NOT the `peer.sh` lock PID or session leader itself if avoidable, or specifically listed in `running.children`), sends `SIGTERM`, returns `{ ok, pid, message }`.

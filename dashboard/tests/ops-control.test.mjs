import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { PeerStore } from "../src/peer-store.mjs";
import { createServer } from "../src/server.mjs";

const OPS_HEADERS = {
  "Content-Type": "application/json",
  "X-Requested-With": "peer-dashboard",
  "X-Peer-Dashboard-Op": "1",
};

async function createControlFixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "peer-ops-ctrl-"));
  const peerHome = path.join(dir, "peer-home");
  const pubDir = path.join(dir, "public");
  const callsDir = path.join(dir, "calls");
  const fakePeerSh = path.join(dir, "fake-peer.sh");

  await fs.mkdir(callsDir, { recursive: true });

  await fs.mkdir(path.join(peerHome, "topics", "root-chat"), { recursive: true });
  await fs.mkdir(path.join(peerHome, "topics", "root-anchor"), { recursive: true });
  await fs.mkdir(path.join(peerHome, "topics", "root-chat.b1"), { recursive: true });
  await fs.mkdir(path.join(peerHome, "topics", "busy-topic", "lock"), {
    recursive: true,
  });
  await fs.mkdir(pubDir, { recursive: true });
  await fs.writeFile(path.join(pubDir, "index.html"), "<!doctype html><title>ok</title>");

  await fs.writeFile(
    path.join(peerHome, "topics", "root-chat", "meta"),
    "agent=claude\nsession=sess-chat-1\ncwd=/tmp\n",
  );
  await fs.writeFile(
    path.join(peerHome, "topics", "root-anchor", "meta"),
    "agent=claude\nsession=anchor\ncwd=/tmp\n",
  );
  await fs.writeFile(
    path.join(peerHome, "topics", "root-chat.b1", "meta"),
    "agent=codex\nsession=sess-b1\ncwd=/tmp\n",
  );
  await fs.writeFile(
    path.join(peerHome, "topics", "root-chat.b1", "parent"),
    "root-chat\n",
  );
  await fs.writeFile(
    path.join(peerHome, "topics", "busy-topic", "meta"),
    "agent=claude\nsession=sess-busy\ncwd=/tmp\n",
  );
  await fs.writeFile(
    path.join(peerHome, "topics", "busy-topic", "lock", "pid"),
    `${process.pid}\n`,
  );

  await fs.writeFile(
    fakePeerSh,
    `#!/bin/sh
set -eu
CALLS_DIR=${JSON.stringify(callsDir)}
SEQ=1
while ! mkdir "$CALLS_DIR/call.$SEQ" 2>/dev/null; do
  SEQ=$((SEQ + 1))
done
REC="$CALLS_DIR/call.$SEQ"
: > "$REC/args"
for a in "$@"; do
  printf '%s\\n' "$a" >> "$REC/args"
done
STDIN_DATA=""
if [ "\${1:-}" = "ask" ]; then
  STDIN_DATA="$(cat)"
  printf '%s\\n' "$STDIN_DATA" > "$REC/stdin"
else
  : > "$REC/stdin"
fi
for a in "$@"; do
  if [ "$a" = "fail-branch" ]; then
    printf 'peer: 分支还有未提交冲突\\n' >&2
    exit 1
  fi
done
if [ "\${1:-}" = "ask" ]; then
  case "$STDIN_DATA" in
    *BACKGROUND_FAIL*)
      sleep 0.35
      printf 'peer: 异步轮次失败\\n' >&2
      exit 2
      ;;
    *BACKGROUND_TURN*)
      sleep 0.35
      exit 0
      ;;
    *SCOPE_FULL*)
      printf 'peer: 作用域并发已满\\n' >&2
      exit 3
      ;;
  esac
fi
printf 'ok: %s\\n' "$*"
exit 0
`,
    { mode: 0o755 },
  );

  const store = new PeerStore({
    peerHome,
    watch: false,
    procInspector: (pid) =>
      Number(pid) === process.pid
        ? { pid: process.pid, stat: "S", command: "peer-bin ask busy-topic" }
        : null,
  });
  const server = createServer({
    store,
    publicDir: pubDir,
    peerHome,
    peerSh: fakePeerSh,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;

  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    store.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function readCalls() {
    try {
      const entries = (await fs.readdir(callsDir))
        .filter((name) => name.startsWith("call."))
        .sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)));
      const out = [];
      for (const name of entries) {
        const recDir = path.join(callsDir, name);
        const argsRaw = await fs.readFile(path.join(recDir, "args"), "utf8");
        const stdin = await fs.readFile(path.join(recDir, "stdin"), "utf8");
        const args = argsRaw === "" ? [] : argsRaw.replace(/\n$/, "").split("\n");
        out.push({ args, stdin });
      }
      return out;
    } catch {
      return [];
    }
  }

  return { origin, peerHome, readCalls };
}

test("ops-control: enforces CSRF & op headers and dispatches ask turns with anchor/busy/validation guards", async (t) => {
  const { origin, readCalls } = await createControlFixture(t);

  // Missing X-Peer-Dashboard-Op -> 403
  const noOp = await fetch(`${origin}/api/ops/ask`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "peer-dashboard",
    },
    body: JSON.stringify({ topic: "root-chat", message: "hi" }),
  });
  assert.equal(noOp.status, 403);

  // Empty message -> 400
  const emptyRes = await fetch(`${origin}/api/ops/ask`, {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({ topic: "root-chat", message: "   " }),
  });
  assert.equal(emptyRes.status, 400);

  // Anchor topic -> 409 ANCHOR_TOPIC
  const anchorRes = await fetch(`${origin}/api/ops/ask`, {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({ topic: "root-anchor", message: "hello" }),
  });
  assert.equal(anchorRes.status, 409);
  assert.equal((await anchorRes.json()).code, "ANCHOR_TOPIC");

  // Running topic without wait -> 409 TOPIC_BUSY
  const busyRes = await fetch(`${origin}/api/ops/ask`, {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({ topic: "busy-topic", message: "hello" }),
  });
  assert.equal(busyRes.status, 409);
  assert.equal((await busyRes.json()).code, "TOPIC_BUSY");

  // Running topic WITH wait: true + model -> accepted & spawned detached!
  const queuedRes = await fetch(`${origin}/api/ops/ask`, {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({
      topic: "busy-topic",
      message: "BACKGROUND_TURN: 继续收尾",
      wait: true,
      model: "group/deepseek1214#max",
    }),
  });
  assert.equal(queuedRes.status, 200);
  const queuedPayload = await queuedRes.json();
  assert.equal(queuedPayload.ok, true);
  assert.equal(queuedPayload.queued, true);
  assert.equal(queuedPayload.completedImmediately, false);

  let calls = [];
  for (let i = 0; i < 30; i += 1) {
    calls = await readCalls();
    if (calls.length > 0) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, [
    "ask",
    "busy-topic",
    "--wait",
    "--model",
    "group/deepseek1214#max",
  ]);
  assert.equal(calls[0].stdin, "BACKGROUND_TURN: 继续收尾\n");
});

test("ops-control: resolves topic scope and passes --scope, surfacing CLI MaxParallel exit as TOPIC_BUSY", async (t) => {
  const { origin, peerHome, readCalls } = await createControlFixture(t);
  await fs.mkdir(path.join(peerHome, "current", "scope-chat"), {
    recursive: true,
  });
  await fs.writeFile(
    path.join(peerHome, "current", "scope-chat", ".topics"),
    "root-chat\n",
  );

  const scopedRes = await fetch(`${origin}/api/ops/ask`, {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({ topic: "root-chat", message: "SCOPED_TURN: 继续" }),
  });
  assert.equal(scopedRes.status, 200);
  const scopedPayload = await scopedRes.json();
  assert.equal(scopedPayload.ok, true);

  let calls = await readCalls();
  for (let i = 0; i < 30 && calls.length === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
    calls = await readCalls();
  }
  assert.deepEqual(calls[0].args, ["ask", "root-chat", "--scope", "scope-chat"]);

  const fullRes = await fetch(`${origin}/api/ops/ask`, {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({ topic: "root-chat", message: "SCOPE_FULL: 排队" }),
  });
  assert.equal(fullRes.status, 409);
  assert.equal((await fullRes.json()).code, "TOPIC_BUSY");
});

function openSse(url) {
  const controller = new AbortController();
  const ready = fetch(url, { signal: controller.signal }).then((response) => {
    if (response.status !== 200) {
      throw new Error(`SSE HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    async function nextEvent() {
      while (true) {
        const boundary = buffer.indexOf("\n\n");
        if (boundary >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          if (!block.trim() || block.startsWith(":")) continue;
          const parsed = { event: "message", data: null, id: null };
          const dataLines = [];
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith("event:")) parsed.event = line.slice(6).trim();
            else if (line.startsWith("id:")) parsed.id = line.slice(3).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
          }
          if (!dataLines.length) continue;
          parsed.data = JSON.parse(dataLines.join("\n"));
          return parsed;
        }
        const { value, done } = await reader.read();
        if (done) throw new Error("SSE stream ended");
        buffer += decoder.decode(value, { stream: true });
      }
    }
    return { nextEvent };
  });
  return {
    ready,
    close() {
      controller.abort();
    },
  };
}

async function nextEventOfType(stream, eventName, timeoutMs = 4000) {
  const client = await stream.ready;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(1, deadline - Date.now());
    const event = await Promise.race([
      client.nextEvent(),
      new Promise((resolve) =>
        setTimeout(() => resolve({ event: "__timeout__" }), remaining),
      ),
    ]);
    if (event.event === eventName) return event;
    if (event.event !== "__timeout__" && event.event !== "patch" && event.event !== "overview") {
      return event;
    }
  }
  throw new Error(`timed out waiting for SSE ${eventName}`);
}

test("ops-control: async ask failure broadcasts ops-error SSE event with topic/code/message", async (t) => {
  const { origin } = await createControlFixture(t);
  const stream = openSse(`${origin}/api/events?mode=patch`);
  t.after(() => stream.close());
  const initial = await nextEventOfType(stream, "overview");
  assert.equal(initial.event, "overview");

  const response = await fetch(`${origin}/api/ops/ask`, {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({
      topic: "root-chat",
      message: "BACKGROUND_FAIL: 后台失败",
    }),
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.completedImmediately, false);

  const opsError = await nextEventOfType(stream, "ops-error");
  stream.close();
  assert.equal(opsError.event, "ops-error");
  assert.equal(opsError.data.topic, "root-chat");
  assert.equal(opsError.data.code, 2);
  assert.match(opsError.data.message, /异步轮次失败/);
});

test("ops-control: executes branch merge, root unmerged rollup, and branch drop with parent safety checks", async (t) => {
  const { origin, peerHome, readCalls } = await createControlFixture(t);

  // Rejects single-branch merge on a root topic unless unmerged: true
  const rootSingle = await fetch(`${origin}/api/ops/merge`, {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({ topic: "root-chat" }),
  });
  assert.equal(rootSingle.status, 400);
  assert.equal((await rootSingle.json()).code, "NOT_A_BRANCH");

  // Merges single branch with land + cleanup
  const branchMerge = await fetch(`${origin}/api/ops/merge`, {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({ topic: "root-chat.b1", land: true, cleanup: true }),
  });
  assert.equal(branchMerge.status, 200);
  assert.equal((await branchMerge.json()).ok, true);

  // Merges all unmerged branches of root topic
  const rootUnmerged = await fetch(`${origin}/api/ops/merge`, {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({ topic: "root-chat", unmerged: true }),
  });
  assert.equal(rootUnmerged.status, 200);

  // Rejects dropping a root topic
  const dropRoot = await fetch(`${origin}/api/ops/drop`, {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({ topic: "root-chat" }),
  });
  assert.equal(dropRoot.status, 400);

  // Drops a branch cleanly
  const dropBranch = await fetch(`${origin}/api/ops/drop`, {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({ topic: "root-chat.b1", force: true }),
  });
  assert.equal(dropBranch.status, 200);
  assert.equal((await dropBranch.json()).ok, true);

  // Surfaces peer-bin merge failure as 409 MERGE_FAILED
  await fs.mkdir(path.join(peerHome, "topics", "fail-branch"), { recursive: true });
  await fs.writeFile(
    path.join(peerHome, "topics", "fail-branch", "meta"),
    "agent=codex\n",
  );
  await fs.writeFile(
    path.join(peerHome, "topics", "fail-branch", "parent"),
    "root-chat\n",
  );
  const failMerge = await fetch(`${origin}/api/ops/merge`, {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({ topic: "fail-branch" }),
  });
  assert.equal(failMerge.status, 409);
  const failBody = await failMerge.json();
  assert.equal(failBody.code, "MERGE_FAILED");
  assert.match(failBody.error, /分支还有未提交冲突/);

  const calls = await readCalls();
  assert.deepEqual(
    calls.map((c) => c.args),
    [
      ["merge", "root-chat.b1", "--no-ask", "--land", "--cleanup"],
      ["merge", "--unmerged", "--from", "root-chat", "--no-ask"],
      ["drop", "root-chat.b1", "--force"],
      ["merge", "fail-branch", "--no-ask"],
    ],
  );
});

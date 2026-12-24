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
  const callsFile = path.join(dir, "calls.jsonl");
  const fakePeerSh = path.join(dir, "fake-peer.mjs");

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
    `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
let stdin = "";
if (args[0] === "ask") {
  stdin = fs.readFileSync(0, "utf8");
}
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ args, stdin }) + "\\n");
if (args.includes("fail-branch")) {
  process.stderr.write("peer: 分支还有未提交冲突\\n");
  process.exit(1);
}
if (args[0] === "ask" && stdin.includes("BACKGROUND_TURN")) {
  setTimeout(() => process.exit(0), 350);
} else {
  process.stdout.write("ok: " + args.join(" ") + "\\n");
  process.exit(0);
}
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
    await new Promise((resolve) => server.close(resolve));
    store.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function readCalls() {
    try {
      const raw = await fs.readFile(callsFile, "utf8");
      return raw
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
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

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { PeerStore } from "../src/peer-store.mjs";
import { createServer } from "../src/server.mjs";
import { TopicSummarizer } from "../src/topic-summarizer.mjs";

async function write(filePath, content = "") {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content);
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "peer-dashboard-server-"));
  const peerHome = path.join(root, ".peer");
  const publicDir = path.join(root, "public");
  await fs.mkdir(path.join(peerHome, "topics"), { recursive: true });
  await fs.mkdir(publicDir, { recursive: true });
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, peerHome, publicDir };
}

function inspectorFor({ processes = {}, children = {} } = {}) {
  return {
    async inspectProcess(pid) {
      return processes[pid] || null;
    },
    async listChildren({ sid }) {
      return children[sid] || [];
    },
  };
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(server.address());
    });
  });
}

async function startServer(t, options = {}) {
  const paths = await fixture(t);
  if (options.indexHtml !== false) {
    await write(path.join(paths.publicDir, "index.html"), "<h1>dashboard</h1>\n");
  }
  if (options.files) {
    for (const [relative, content] of Object.entries(options.files)) {
      await write(path.join(paths.publicDir, relative), content);
    }
  }

  const procInspector = options.procInspector || inspectorFor();
  const store = new PeerStore({
    peerHome: paths.peerHome,
    procInspector,
    now: options.now,
  });
  const server = createServer({
    store,
    peerHome: paths.peerHome,
    publicDir: paths.publicDir,
    peerSh: options.peerSh ?? "/definitely/missing/peer.sh",
    procInspector,
    signalProcess: options.signalProcess,
    overviewIntervalMs: options.overviewIntervalMs ?? 40,
    streamIntervalMs: options.streamIntervalMs ?? 25,
    heartbeatMs: options.heartbeatMs ?? 5000,
  });
  const address = await listen(server);
  t.after(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
  });
  return {
    ...paths,
    server,
    store,
    baseUrl: `http://127.0.0.1:${address.port}`,
  };
}

async function createSimpleTopic(peerHome, name = "topic-a") {
  const dir = path.join(peerHome, "topics", name);
  await write(
    path.join(dir, "meta"),
    `agent=codex\nsession=session-${name}\ncwd=/work/repos/${name}\n`,
  );
  await write(
    path.join(dir, "transcript.md"),
    [
      "",
      "## 2026-11-25 10:00:00 CST · user → codex",
      "",
      "> hello",
      "",
    ].join("\n"),
  );
  await write(path.join(dir, "raw", "001-codex.log"), '{"type":"turn.started"}\n');
  await write(path.join(dir, "raw", "001-codex.log.answer"), "done\n");
  return dir;
}

async function createDeadlockTopic(
  peerHome,
  name = "deadlock-topic",
  { pid = 9001, token = "round-token-deadlock" } = {},
) {
  const dir = await createSimpleTopic(peerHome, name);
  await write(
    path.join(dir, "lock", "info"),
    `agent=codex\ncwd=/work/${name}\nuses=deploy\n`,
  );
  await write(path.join(dir, "lock", "pid"), `${pid}\n`);
  await write(path.join(dir, "lock", "round"), `sid=9002\ntoken=${token}\n`);
  await write(path.join(dir, "plan.md"), "# preserved plan\n");
  await write(path.join(peerHome, "rounds", token), "");
  return { dir, token };
}

async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function openSse(url, options = {}) {
  const controller = new AbortController();
  const response = await fetch(url, {
    signal: controller.signal,
    headers: options.headers,
  });
  assert.equal(response.status, 200);
  assert.match(
    response.headers.get("content-type") || "",
    /^text\/event-stream/,
  );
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
        const parsed = { event: "message", data: null, id: null, raw: block };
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

  return {
    response,
    nextEvent,
    close() {
      controller.abort();
    },
  };
}

test("overview, topic detail, raw endpoint, and static index are served", async (t) => {
  const context = await startServer(t, {
    files: {
      "app.js": "export const ok = true;\n",
    },
  });
  await createSimpleTopic(context.peerHome);

  const overviewResponse = await fetch(`${context.baseUrl}/api/overview`);
  assert.equal(overviewResponse.status, 200);
  const overview = await overviewResponse.json();
  assert.equal(overview.topics.length, 1);
  assert.equal(overview.topics[0].name, "topic-a");
  assert.equal(overview.topics[0].status, "idle");

  const detailResponse = await fetch(`${context.baseUrl}/api/topics/topic-a`);
  assert.equal(detailResponse.status, 200);
  const detail = await detailResponse.json();
  assert.equal(detail.topic.session, "session-topic-a");
  assert.equal(detail.turns.length, 1);
  assert.equal(detail.rounds[0].logFile, "001-codex.log");

  const rawResponse = await fetch(
    `${context.baseUrl}/api/topics/topic-a/raw/001-codex.log?mode=parsed&limit=1`,
  );
  assert.equal(rawResponse.status, 200);
  const raw = await rawResponse.json();
  assert.equal(raw.topic, "topic-a");
  assert.equal(raw.events.length, 1);
  assert.ok(raw.offset > 0);

  const indexResponse = await fetch(`${context.baseUrl}/`);
  assert.equal(indexResponse.status, 200);
  assert.match(await indexResponse.text(), /dashboard/);
  assert.match(indexResponse.headers.get("content-type"), /text\/html/);

  const jsResponse = await fetch(`${context.baseUrl}/app.js`);
  assert.equal(jsResponse.status, 200);
  assert.match(jsResponse.headers.get("content-type"), /javascript/);

  const missingResponse = await fetch(`${context.baseUrl}/missing.js`);
  assert.equal(missingResponse.status, 404);
});

test("missing index returns a friendly HTML placeholder", async (t) => {
  const context = await startServer(t, { indexHtml: false });
  const response = await fetch(`${context.baseUrl}/`, {
    headers: { Accept: "text/html" },
  });
  assert.equal(response.status, 404);
  assert.match(response.headers.get("content-type"), /text\/html/);
  assert.match(await response.text(), /frontend is not built/);
});

test("API and static paths reject traversal attempts", async (t) => {
  const context = await startServer(t);
  const topicDir = await createSimpleTopic(context.peerHome);
  await write(path.join(topicDir, "meta"), "SECRET_META_VALUE\n");

  const topicTraversal = await fetch(
    `${context.baseUrl}/api/topics/..%2Fsecret/raw/001-codex.log`,
  );
  assert.equal(topicTraversal.status, 400);

  const rawTraversal = await fetch(
    `${context.baseUrl}/api/topics/topic-a/raw/..%2Fmeta`,
  );
  assert.equal(rawTraversal.status, 400);
  const rawText = await rawTraversal.text();
  assert.doesNotMatch(rawText, /SECRET_META_VALUE/);

  const staticTraversal = await fetch(`${context.baseUrl}/..%2FSPEC.md`);
  assert.equal(staticTraversal.status, 403);
});

test("all POST ops require the CSRF header", async (t) => {
  const context = await startServer(t);
  await createSimpleTopic(context.peerHome);
  const calls = [];

  const missing = await fetch(`${context.baseUrl}/api/ops/stop-round`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ topic: "topic-a" }),
  });
  assert.equal(missing.status, 403);

  const wrong = await fetch(`${context.baseUrl}/api/ops/kill-child`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "not-peer-dashboard",
    },
    body: JSON.stringify({ topic: "topic-a", pid: 123 }),
  });
  assert.equal(wrong.status, 403);

  const gc = await fetch(`${context.baseUrl}/api/ops/gc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(gc.status, 403);

  const clearDeadlockWithoutCsrf = await fetch(
    `${context.baseUrl}/api/ops/clear-deadlock`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Peer-Dashboard-Op": "1",
      },
      body: JSON.stringify({ topic: "topic-a" }),
    },
  );
  assert.equal(clearDeadlockWithoutCsrf.status, 403);

  const clearDeadlockWithoutOpsHeader = await fetch(
    `${context.baseUrl}/api/ops/clear-deadlock`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "peer-dashboard",
      },
      body: JSON.stringify({ topic: "topic-a" }),
    },
  );
  assert.equal(clearDeadlockWithoutOpsHeader.status, 403);
  assert.deepEqual(calls, []);
});

test("clear-deadlock removes the stale lock and round marker but preserves history", async (t) => {
  const context = await startServer(t);
  const { dir, token } = await createDeadlockTopic(context.peerHome);
  const before = await Promise.all(
    ["meta", "transcript.md", "plan.md", "raw/001-codex.log"].map((name) =>
      fs.readFile(path.join(dir, name), "utf8"),
    ),
  );

  const detailBefore = await fetch(`${context.baseUrl}/api/topics/deadlock-topic`);
  assert.equal(detailBefore.status, 200);
  assert.equal((await detailBefore.json()).topic.status, "deadlock");

  const response = await fetch(`${context.baseUrl}/api/ops/clear-deadlock`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "peer-dashboard",
      "X-Peer-Dashboard-Op": "1",
    },
    body: JSON.stringify({ topic: "deadlock-topic" }),
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.ok, true);
  assert.equal(result.cleared, true);
  assert.equal(result.markerRemoved, true);
  assert.equal(await pathExists(path.join(dir, "lock")), false);
  assert.equal(
    await pathExists(path.join(context.peerHome, "rounds", token)),
    false,
  );

  const after = await Promise.all(
    ["meta", "transcript.md", "plan.md", "raw/001-codex.log"].map((name) =>
      fs.readFile(path.join(dir, name), "utf8"),
    ),
  );
  assert.deepEqual(after, before);
  const detailAfter = await fetch(`${context.baseUrl}/api/topics/deadlock-topic`);
  assert.equal(detailAfter.status, 200);
  assert.notEqual((await detailAfter.json()).topic.status, "deadlock");
});

test("clear-deadlock rejects non-deadlocks, unsafe names, and a live peer.sh race", async (t) => {
  const idleContext = await startServer(t);
  await createSimpleTopic(idleContext.peerHome, "idle-topic");

  const runningContext = await startServer(t, {
    procInspector: runningInspector(),
  });
  await createRunningTopic(runningContext.peerHome, "running-topic");

  const stalledContext = await startServer(t, {
    procInspector: runningInspector(),
    now: () => new Date(Date.now() + 10 * 60 * 1000),
  });
  await createRunningTopic(stalledContext.peerHome, "stalled-topic");

  async function clear(context, body) {
    return fetch(`${context.baseUrl}/api/ops/clear-deadlock`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "peer-dashboard",
        "X-Peer-Dashboard-Op": "1",
      },
      body: JSON.stringify(body),
    });
  }

  const idle = await clear(idleContext, { topic: "idle-topic" });
  assert.equal(idle.status, 409);
  assert.equal((await idle.json()).code, "NOT_DEADLOCK");

  const running = await clear(runningContext, { topic: "running-topic" });
  assert.equal(running.status, 409);
  assert.equal((await running.json()).code, "NOT_DEADLOCK");

  const stalled = await clear(stalledContext, { topic: "stalled-topic" });
  assert.equal(stalled.status, 409);
  assert.equal((await stalled.json()).code, "NOT_DEADLOCK");

  const invalid = await clear(idleContext, { topic: "../escape" });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).code, "INVALID_TOPIC");

  const unsafeToken = await createDeadlockTopic(
    idleContext.peerHome,
    "unsafe-token",
    { token: "safe-token" },
  );
  await write(
    path.join(unsafeToken.dir, "lock", "round"),
    "sid=9002\ntoken=../escape\n",
  );
  const unsafe = await clear(idleContext, { topic: "unsafe-token" });
  assert.equal(unsafe.status, 409);
  assert.equal((await unsafe.json()).code, "INVALID_ROUND_TOKEN");
  assert.equal(await pathExists(path.join(unsafeToken.dir, "lock")), true);

  let inspections = 0;
  const raceContext = await startServer(t, {
    procInspector: {
      async inspectProcess() {
        inspections += 1;
        if (inspections === 1) return null;
        return {
          alive: true,
          stat: "S",
          command: "bash /tmp/peer.sh ask race-topic",
        };
      },
      async listChildren() {
        return [];
      },
    },
  });
  const { dir } = await createDeadlockTopic(raceContext.peerHome, "race-topic");
  const race = await clear(raceContext, { topic: "race-topic" });
  assert.equal(race.status, 409);
  assert.equal((await race.json()).code, "ACTIVE_PEER_PROCESS");
  assert.equal(await pathExists(path.join(dir, "lock")), true);
});

test("clear-deadlock batch clears deadlocks and safely skips other topics", async (t) => {
  const context = await startServer(t);
  const first = await createDeadlockTopic(context.peerHome, "deadlock-a", {
    pid: 9101,
    token: "round-token-a",
  });
  const second = await createDeadlockTopic(context.peerHome, "deadlock-b", {
    pid: 9102,
    token: "round-token-b",
  });
  await createSimpleTopic(context.peerHome, "idle-topic");

  const response = await fetch(`${context.baseUrl}/api/ops/clear-deadlock`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "peer-dashboard",
      "X-Peer-Dashboard-Op": "1",
    },
    body: JSON.stringify({
      topics: ["deadlock-a", "idle-topic", "deadlock-b", "missing-topic"],
    }),
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.cleared, ["deadlock-a", "deadlock-b"]);
  assert.deepEqual(
    result.skipped.map((item) => [item.topic, item.code]),
    [
      ["idle-topic", "NOT_DEADLOCK"],
      ["missing-topic", "TOPIC_NOT_FOUND"],
    ],
  );
  assert.equal(await pathExists(path.join(first.dir, "lock")), false);
  assert.equal(await pathExists(path.join(second.dir, "lock")), false);
});

test("GC preview/execute call the detected script and require confirmation", async (t) => {
  const scriptDir = await fs.mkdtemp(path.join(os.tmpdir(), "peer-dashboard-gc-"));
  t.after(() => fs.rm(scriptDir, { recursive: true, force: true }));
  const peerSh = path.join(scriptDir, "peer.sh");
  await write(
    peerSh,
    '#!/bin/sh\nprintf "fake gc: %s peer_home=%s\\n" "$*" "$PEER_HOME"\n',
  );
  await fs.chmod(peerSh, 0o755);
  const context = await startServer(t, { peerSh });

  const preview = await fetch(`${context.baseUrl}/api/ops/gc`);
  assert.equal(preview.status, 200);
  const previewResult = await preview.json();
  assert.equal(previewResult.ok, true);
  assert.equal(previewResult.exitCode, 0);
  assert.match(previewResult.output, /fake gc: gc/);
  assert.match(previewResult.output, new RegExp(context.peerHome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

  const missingConfirm = await fetch(`${context.baseUrl}/api/ops/gc`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "peer-dashboard",
    },
    body: JSON.stringify({ confirm: false }),
  });
  assert.equal(missingConfirm.status, 400);

  const execute = await fetch(`${context.baseUrl}/api/ops/gc`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "peer-dashboard",
    },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(execute.status, 200);
  const executeResult = await execute.json();
  assert.equal(executeResult.ok, true);
  assert.match(executeResult.output, /fake gc: gc --yes/);
});

async function createRunningTopic(peerHome, name = "ops-topic") {
  const dir = path.join(peerHome, "topics", name);
  await write(
    path.join(dir, "meta"),
    `agent=codex\nsession=s-${name}\ncwd=/work/${name}\n`,
  );
  await write(path.join(dir, "lock", "pid"), "7000\n");
  await write(
    path.join(dir, "lock", "info"),
    `agent=codex\ncwd=/work/${name}\ntimeout=1800\nuses=deploy\n`,
  );
  await write(path.join(dir, "lock", "round"), "sid=7001\ntoken=round-token\n");
  await write(
    path.join(dir, "raw", "001-codex.log"),
    '{"type":"item.completed","item":{"id":"m","type":"agent_message","text":"working"}}\n',
  );
  return dir;
}

function runningInspector() {
  return inspectorFor({
    processes: {
      7000: {
        alive: true,
        stat: "S",
        command: "bash /tmp/peer.sh ask ops-topic --agent codex",
        elapsedSec: 120,
      },
      7002: {
        alive: true,
        stat: "S",
        command: "node worker.mjs",
      },
      7003: {
        alive: true,
        stat: "S",
        command: "bash /tmp/peer.sh gc",
      },
    },
    children: {
      7001: [
        { pid: 7002, stat: "S", etime: "00:20", command: "node worker.mjs" },
        { pid: 7003, stat: "S", etime: "00:21", command: "bash /tmp/peer.sh gc" },
      ],
    },
  });
}

test("stop-round validates target and signals only a live peer.sh process", async (t) => {
  const signals = [];
  const context = await startServer(t, {
    procInspector: runningInspector(),
    signalProcess(pid, signal) {
      signals.push([pid, signal]);
      return true;
    },
  });
  await createRunningTopic(context.peerHome);

  const response = await fetch(`${context.baseUrl}/api/ops/stop-round`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "peer-dashboard",
    },
    body: JSON.stringify({ topic: "ops-topic" }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    pid: 7000,
    message: "sent SIGTERM to peer.sh pid 7000",
  });
  assert.deepEqual(signals, [[7000, "SIGTERM"]]);
});

test("stop-round refuses a peer.sh process that targets a different topic", async (t) => {
  const signals = [];
  const context = await startServer(t, {
    procInspector: inspectorFor({
      processes: {
        7100: {
          alive: true,
          stat: "S",
          command: "bash /tmp/peer.sh ask another-topic",
          elapsedSec: 20,
        },
      },
    }),
    signalProcess(pid, signal) {
      signals.push([pid, signal]);
      return true;
    },
  });
  const dir = await createRunningTopic(context.peerHome, "wrong-topic");
  await write(path.join(dir, "lock", "pid"), "7100\n");

  const response = await fetch(`${context.baseUrl}/api/ops/stop-round`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "peer-dashboard",
    },
    body: JSON.stringify({ topic: "wrong-topic" }),
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "TOPIC_MISMATCH");
  assert.deepEqual(signals, []);
});

test("kill-child rejects outsiders, lock pid, and peer.sh children", async (t) => {
  const signals = [];
  const context = await startServer(t, {
    procInspector: runningInspector(),
    signalProcess(pid, signal) {
      signals.push([pid, signal]);
      return true;
    },
  });
  await createRunningTopic(context.peerHome);

  async function post(pid) {
    return fetch(`${context.baseUrl}/api/ops/kill-child`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "peer-dashboard",
      },
      body: JSON.stringify({ topic: "ops-topic", pid }),
    });
  }

  const outsider = await post(7999);
  assert.equal(outsider.status, 409);
  assert.equal((await outsider.json()).code, "NOT_ACTIVE_CHILD");

  const lockPid = await post(7000);
  assert.equal(lockPid.status, 409);
  assert.equal((await lockPid.json()).code, "PROTECTED_PID");

  const sessionLeader = await post(7001);
  assert.equal(sessionLeader.status, 409);
  assert.equal((await sessionLeader.json()).code, "PROTECTED_PID");

  const peerChild = await post(7003);
  assert.equal(peerChild.status, 409);
  assert.equal((await peerChild.json()).code, "PROTECTED_PID");
  assert.deepEqual(signals, []);

  const child = await post(7002);
  assert.equal(child.status, 200);
  assert.deepEqual(await child.json(), {
    ok: true,
    pid: 7002,
    message: "sent SIGTERM to child pid 7002",
  });
  assert.deepEqual(signals, [[7002, "SIGTERM"]]);
});

test("topic SSE emits snapshot, append, then reset and fresh snapshot on truncation", async (t) => {
  const context = await startServer(t, { streamIntervalMs: 20 });
  const topicDir = await createSimpleTopic(context.peerHome, "stream-topic");
  const logPath = path.join(topicDir, "raw", "001-codex.log");
  const firstLine =
    '{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"one"}}\n';
  await write(logPath, firstLine);

  const stream = await openSse(
    `${context.baseUrl}/api/topics/stream-topic/stream?file=001-codex.log`,
  );
  t.after(() => stream.close());

  const snapshot = await stream.nextEvent();
  assert.equal(snapshot.event, "snapshot");
  assert.equal(snapshot.id, `001-codex.log:${snapshot.data.offset}`);
  assert.equal(snapshot.data.events.length, 1);
  assert.equal(snapshot.data.events[0].detail, "one");

  const secondLine =
    '{"type":"item.completed","item":{"id":"m2","type":"agent_message","text":"two"}}\n';
  await fs.appendFile(logPath, secondLine);
  const append = await stream.nextEvent();
  assert.equal(append.event, "append");
  assert.equal(append.data.fromOffset, snapshot.data.offset);
  assert.ok(append.data.nextOffset > append.data.fromOffset);
  assert.equal(append.data.events[0].detail, "two");
  assert.equal(append.data.reset, false);
  assert.equal(append.id, `001-codex.log:${append.data.nextOffset}`);

  const replacement =
    '{"type":"item.completed","item":{"id":"m3","type":"agent_message","text":"new"}}\n';
  await fs.writeFile(logPath, replacement);
  const reset = await stream.nextEvent();
  assert.equal(reset.event, "reset");
  assert.equal(reset.data.file, "001-codex.log");
  assert.equal(reset.data.reason, "truncated");

  const rebuilt = await stream.nextEvent();
  assert.equal(rebuilt.event, "snapshot");
  assert.equal(rebuilt.data.events.length, 1);
  assert.equal(rebuilt.data.events[0].detail, "new");
  assert.equal(rebuilt.id, `001-codex.log:${rebuilt.data.offset}`);
});

test("overview SSE emits overview on connect and refreshes", async (t) => {
  const context = await startServer(t, { overviewIntervalMs: 30 });
  await createSimpleTopic(context.peerHome);
  const stream = await openSse(`${context.baseUrl}/api/stream`);
  t.after(() => stream.close());

  const first = await stream.nextEvent();
  assert.equal(first.event, "overview");
  assert.equal(first.data.topics.length, 1);
  assert.equal(first.data.topics[0].name, "topic-a");

  await createSimpleTopic(context.peerHome, "topic-b");
  const second = await stream.nextEvent();
  assert.equal(second.event, "overview");
  assert.equal(second.data.topics.length, 2);
});

test("overview SSE /api/events alias preserves the legacy /api/stream endpoint", async (t) => {
  const context = await startServer(t, { overviewIntervalMs: 40 });
  await createSimpleTopic(context.peerHome);

  for (const route of ["/api/events", "/api/stream"]) {
    const stream = await openSse(`${context.baseUrl}${route}`);
    const event = await stream.nextEvent();
    stream.close();
    assert.equal(event.event, "overview");
    assert.equal(event.data.topics[0].name, "topic-a");
  }
});

test("overview SSE ?mode=patch emits full overview once then compact delta patches", async (t) => {
  const context = await startServer(t, { overviewIntervalMs: 30 });
  for (let i = 0; i < 12; i += 1) {
    await createSimpleTopic(context.peerHome, `hist-${i}`);
  }
  const stream = await openSse(`${context.baseUrl}/api/events?mode=patch`);
  t.after(() => stream.close());

  const first = await stream.nextEvent();
  assert.equal(first.event, "overview");
  assert.equal(first.data.topics.length, 12);

  await createSimpleTopic(context.peerHome, "live-new");
  const second = await stream.nextEvent();
  assert.equal(second.event, "patch");
  assert.equal(second.data.baseRevision, first.data.revision);
  assert.equal(second.data.upserts.length, 1);
  assert.equal(second.data.upserts[0].name, "live-new");
  assert.equal(second.data.stats.totalTopics, 13);
});

test("topic SSE resets when the log path is atomically rotated", async (t) => {
  const context = await startServer(t, { streamIntervalMs: 20 });
  const topicDir = await createSimpleTopic(context.peerHome, "rotate-topic");
  const logPath = path.join(topicDir, "raw", "001-codex.log");
  await write(
    logPath,
    '{"type":"item.completed","item":{"id":"old","type":"agent_message","text":"old"}}\n',
  );
  const stream = await openSse(
    `${context.baseUrl}/api/topics/rotate-topic/stream?file=001-codex.log`,
  );
  t.after(() => stream.close());

  const snapshot = await stream.nextEvent();
  assert.equal(snapshot.event, "snapshot");
  assert.equal(snapshot.data.events[0].detail, "old");

  const rotatedPath = `${logPath}.rotated`;
  await write(
    rotatedPath,
    '{"type":"item.completed","item":{"id":"new","type":"agent_message","text":"rotated"}}\n',
  );
  await fs.rename(rotatedPath, logPath);

  const reset = await stream.nextEvent();
  assert.equal(reset.event, "reset");
  assert.equal(reset.data.reason, "rotated");
  const rebuilt = await stream.nextEvent();
  assert.equal(rebuilt.event, "snapshot");
  assert.equal(rebuilt.data.events[0].detail, "rotated");
});

test("topic SSE keeps a half line buffered until its newline arrives", async (t) => {
  const context = await startServer(t, { streamIntervalMs: 20 });
  const topicDir = await createSimpleTopic(context.peerHome, "half-topic");
  const logPath = path.join(topicDir, "raw", "001-codex.log");
  await write(logPath, "");
  const stream = await openSse(
    `${context.baseUrl}/api/topics/half-topic/stream?file=001-codex.log`,
  );
  t.after(() => stream.close());

  const snapshot = await stream.nextEvent();
  assert.equal(snapshot.event, "snapshot");
  assert.equal(snapshot.data.events.length, 0);

  const line =
    '{"type":"item.completed","item":{"id":"half","type":"agent_message","text":"完整行"}}\n';
  await fs.appendFile(logPath, line.slice(0, -8));
  await new Promise((resolve) => setTimeout(resolve, 80));
  await fs.appendFile(logPath, line.slice(-8));

  const append = await stream.nextEvent();
  assert.equal(append.event, "append");
  assert.equal(append.data.events.length, 1);
  assert.equal(append.data.events[0].detail, "完整行");
  assert.equal(append.data.fromOffset, snapshot.data.offset);
});

test("orchestration endpoint merges branch family and returns 404 for missing topics", async (t) => {
  const context = await startServer(t, {
    now: () => new Date(Date.parse("2026-12-22T12:00:00Z")),
  });
  await createSimpleTopic(context.peerHome, "orch-root");
  const rootDir = path.join(context.peerHome, "topics", "orch-root");
  const branchName = "orch-root.b1-helper";
  const branchDir = path.join(context.peerHome, "topics", branchName);
  await write(path.join(rootDir, "branches"), `${branchName}\n`);
  await write(
    path.join(rootDir, "board.jsonl"),
    `${JSON.stringify({
      seq: 1,
      time: "2026-12-22T10:00:00+08:00",
      from: "agy",
      topic: branchName,
      kind: "fork",
      text: "go help",
    })}\n`,
  );
  await write(path.join(rootDir, "tasks.json"), JSON.stringify({
    topic: "orch-root",
    tasks: [
      {
        id: 1,
        parent_id: null,
        title: "helper task",
        body: "do it",
        status: "claimed",
        owner: branchName,
        result: "",
        verify_cmd: "true",
        verify_cwd: "/tmp",
        created_at: "c1",
        updated_at: "u1",
      },
    ],
  }));
  await write(path.join(branchDir, "meta"), "agent=claude\n");
  await write(path.join(branchDir, "parent"), "orch-root\n");

  const response = await fetch(
    `${context.baseUrl}/api/topics/${branchName}/orchestration`,
  );
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.requestedTopic, branchName);
  assert.equal(payload.rootTopic, "orch-root");
  assert.equal(payload.mode, "discuss_async");
  assert.deepEqual(
    payload.stages.map((stage) => stage.key),
    ["dispatch", "execute", "board", "converge"],
  );
  assert.deepEqual(
    payload.nodes.map((node) => node.name),
    ["orch-root", branchName],
  );
  assert.equal(payload.board.source, "mirror");
  assert.equal(payload.board.head, 1);
  assert.equal(payload.board.tasks[0].verifyCmd, "true");
  assert.equal(payload.boardTicks.length, 1);
  assert.equal(payload.boardTicks[0].author, "agy");
  assert.ok(payload.timeline.length >= 2);
  assert.equal(
    payload.edges.some(
      (edge) => edge.kind === "dispatch" && edge.to === branchName,
    ),
    true,
  );
  assert.equal(
    payload.edges.some(
      (edge) =>
        edge.kind === "board_task" &&
        edge.from === "orch-root" &&
        edge.to === branchName &&
        edge.active === true,
    ),
    true,
  );

  const missing = await fetch(
    `${context.baseUrl}/api/topics/no-such-topic/orchestration`,
  );
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, "TOPIC_NOT_FOUND");

  const postResponse = await fetch(
    `${context.baseUrl}/api/topics/orch-root/orchestration`,
    { method: "POST" },
  );
  assert.equal(postResponse.status, 405);
});

test("POST /api/summaries/ensure filters invalid names, queues AI summaries, and refreshes overview", async (t) => {
  const peerHome = await fs.mkdtemp(path.join(os.tmpdir(), "peer-sum-api-"));
  t.after(() => fs.rm(peerHome, { recursive: true, force: true }));
  const topicDir = path.join(peerHome, "topics", "sum-topic");
  await write(path.join(topicDir, "meta"), "agent=claude\ncwd=/work/app\n");
  await write(
    path.join(topicDir, "state.json"),
    JSON.stringify({
      goal: "建立监控告警排查的主话题锚点。请仅回复 ANCHOR_READY。",
      summary: "ANCHOR_READY",
    }),
  );

  let server;
  const store = new (await import("../src/peer-store.mjs")).PeerStore({
    peerHome,
    watch: false,
  });
  const summarizer = new TopicSummarizer({
    peerHome,
    store,
    env: { MAGPIE_API_KEY: "test-key" },
    onSummarized: (name) => store.invalidate(name),
    fetch: async () => ({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                title: "监控告警排查与定位",
                digest: "已完成告警根因排查并归档结论。",
              }),
            },
          },
        ],
      }),
    }),
  });
  server = createServer({
    peerHome,
    store,
    summarizer,
    enableAiSummary: true,
    watch: false,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  // GET must return 405
  const getResp = await fetch(`${baseUrl}/api/summaries/ensure`);
  assert.equal(getResp.status, 405);

  // POST filters traversal names and queues valid topic
  const postResp = await fetch(`${baseUrl}/api/summaries/ensure`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "peer-dashboard",
    },
    body: JSON.stringify({ topics: ["../etc/passwd", "sum-topic"] }),
  });
  assert.equal(postResp.status, 200);
  const body = await postResp.json();
  assert.deepEqual(body, { ok: true, enabled: true, queued: ["sum-topic"] });

  // Wait briefly for async summarizer job to finish and persist cache
  await new Promise((r) => setTimeout(r, 120));
  const overviewResp = await fetch(`${baseUrl}/api/overview`);
  const overview = await overviewResp.json();
  const topic = overview.topics.find((item) => item.name === "sum-topic");
  assert.equal(topic?.displayTitle, "监控告警排查与定位");
  assert.equal(topic?.displaySummary, "已完成告警根因排查并归档结论。");
  assert.equal(topic?.summarySource, "ai");
  assert.equal(topic?.summaryStale, false);
});

function rawHttpRequest(port, { method = "GET", path: requestPath = "/api/overview", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: requestPath, headers },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test("API enforces loopback Host and Origin guards and blocks CSRF on every POST route", async (t) => {
  const context = await startServer(t);
  await createSimpleTopic(context.peerHome);
  const { port } = context.server.address();

  const badHost = await rawHttpRequest(port, {
    headers: { Host: "evil.example" },
  });
  assert.equal(badHost.status, 403);
  assert.equal(JSON.parse(badHost.body).code, "ORIGIN_REJECTED");

  const rebindingHost = await rawHttpRequest(port, {
    headers: { Host: `127.0.0.1.evil.example:${port}` },
  });
  assert.equal(rebindingHost.status, 403);
  assert.equal(JSON.parse(rebindingHost.body).code, "ORIGIN_REJECTED");

  const localhostHost = await rawHttpRequest(port, {
    headers: { Host: `localhost:${port}` },
  });
  assert.equal(localhostHost.status, 200);

  const ipv6Host = await rawHttpRequest(port, {
    headers: { Host: `[::1]:${port}` },
  });
  assert.equal(ipv6Host.status, 200);

  const badOrigin = await rawHttpRequest(port, {
    headers: {
      Host: `127.0.0.1:${port}`,
      Origin: "http://evil.example",
    },
  });
  assert.equal(badOrigin.status, 403);
  assert.equal(JSON.parse(badOrigin.body).code, "ORIGIN_REJECTED");

  for (const origin of [
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    "null",
    "file://",
  ]) {
    const allowed = await rawHttpRequest(port, {
      headers: { Host: `127.0.0.1:${port}`, Origin: origin },
    });
    assert.equal(allowed.status, 200, `origin ${origin} should pass`);
  }

  // Every POST /api/* route now requires X-Requested-With: peer-dashboard
  const summariesMissing = await rawHttpRequest(port, {
    method: "POST",
    path: "/api/summaries/ensure",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ topics: ["topic-a"] }),
  });
  assert.equal(summariesMissing.status, 403);
  assert.equal(JSON.parse(summariesMissing.body).code, "CSRF_REJECTED");

  const summariesWithHeader = await rawHttpRequest(port, {
    method: "POST",
    path: "/api/summaries/ensure",
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "peer-dashboard",
    },
    body: JSON.stringify({ topics: ["topic-a"] }),
  });
  assert.equal(summariesWithHeader.status, 200);
});

test("overview SSE resumes incrementally only when Last-Event-ID bootId matches", async (t) => {
  const context = await startServer(t, {
    overviewIntervalMs: 500,
    heartbeatMs: 5000,
  });
  await createSimpleTopic(context.peerHome);
  const first = await context.store.getOverviewSnapshot();
  assert.equal(first.revision, 1);
  assert.equal(first.payload.bootId, context.store.bootId);

  await createSimpleTopic(context.peerHome, "resume-topic-two");
  context.store.invalidate();
  const latest = await context.store.getOverviewSnapshot();
  assert.equal(latest.revision, 2);

  const overviewJson = await (
    await fetch(`${context.baseUrl}/api/overview`)
  ).json();
  assert.equal(overviewJson.bootId, context.store.bootId);
  const csp = (
    await fetch(`${context.baseUrl}/api/overview`)
  ).headers.get("content-security-policy");
  assert.equal(
    csp,
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self' data:; frame-ancestors 'none'",
  );

  // Matching bootId + cached patch range -> only incremental patch frames replayed
  const resumed = await openSse(`${context.baseUrl}/api/events?mode=patch`, {
    headers: { "Last-Event-ID": `${context.store.bootId}:1` },
  });
  const replay = await resumed.nextEvent();
  resumed.close();
  assert.equal(replay.event, "patch");
  assert.equal(replay.id, `${context.store.bootId}:2`);
  assert.equal(replay.data.baseRevision, 1);
  assert.equal(replay.data.revision, 2);
  assert.equal(replay.data.bootId, context.store.bootId);
  assert.equal(replay.data.upserts[0].name, "resume-topic-two");

  // Query lastEventId/bootId behaves the same as Last-Event-ID header
  const queryResumed = await openSse(
    `${context.baseUrl}/api/events?mode=patch&lastEventId=${encodeURIComponent(`${context.store.bootId}:1`)}&bootId=${encodeURIComponent(context.store.bootId)}`,
  );
  const queryReplay = await queryResumed.nextEvent();
  queryResumed.close();
  assert.equal(queryReplay.event, "patch");
  assert.equal(queryReplay.data.revision, 2);

  // Boot mismatch -> fresh full overview carrying the new bootId
  const rebooted = await openSse(`${context.baseUrl}/api/events?mode=patch`, {
    headers: { "Last-Event-ID": "stale-boot-id:1" },
  });
  const full = await rebooted.nextEvent();
  rebooted.close();
  assert.equal(full.event, "overview");
  assert.equal(full.data.bootId, context.store.bootId);
  assert.equal(full.data.revision, 2);
  assert.equal(full.data.topics.length, 2);
});


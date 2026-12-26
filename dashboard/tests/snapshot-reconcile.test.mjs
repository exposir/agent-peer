import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { PeerStore } from "../src/peer-store.mjs";
import { createServer } from "../src/server.mjs";
import { createWorktreeProber } from "../src/worktree-prober.mjs";

function gitSync(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function makeWorktreeRepo(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "peer-wt-reconcile-repo-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  gitSync(root, ["init", "-b", "main"]);
  await write(path.join(root, "README.md"), "base\n");
  gitSync(root, ["add", "."]);
  gitSync(root, [
    "-c",
    "user.name=peer-test",
    "-c",
    "user.email=peer-test@example.com",
    "commit",
    "-m",
    "init",
  ]);
  return root;
}

async function seedWorktreeTopic(peerHome, repo, { topic, branch, worktreePath }) {
  await fs.mkdir(path.dirname(worktreePath), { recursive: true });
  gitSync(repo, ["worktree", "add", "-b", branch, worktreePath, "HEAD"]);
  const rootDir = path.join(peerHome, "topics", "main-topic");
  await write(path.join(rootDir, "meta"), "agent=claude\nsession=s-root\ncwd=/work/repo\n");
  await write(path.join(rootDir, "branches"), `${topic}\n`);
  const dir = path.join(peerHome, "topics", topic);
  await write(path.join(dir, "meta"), "agent=claude\nsession=s-wt\ncwd=" + worktreePath + "\n");
  await write(path.join(dir, "parent"), "main-topic\n");
  await write(
    path.join(dir, "state.json"),
    JSON.stringify({ topic, status: "waiting", last_rc: 0 }),
  );
  await write(path.join(dir, "raw", "001-claude.log"), "work\n");
  await write(path.join(dir, "raw", "001-claude.log.answer"), "done\n");
  await write(
    path.join(dir, "worktree"),
    [
      `path=${worktreePath}`,
      `branch=${branch}`,
      `repo=${repo}`,
      "base_ref=HEAD",
      `base_sha=${gitSync(repo, ["rev-parse", "HEAD"])}`,
      "",
    ].join("\n"),
  );
  return dir;
}

async function write(filePath, content = "") {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, { timeoutMs = 5000, stepMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(stepMs);
  }
  throw new Error("condition not reached before timeout");
}

function livePeerProcess(pid = 4242) {
  return {
    alive: true,
    pid,
    stat: "S",
    command: "/usr/local/bin/peer-bin say claude",
    elapsedSec: 10,
    etime: "00:10",
  };
}

function inspectorFor(livePid = 4242) {
  return {
    async inspectProcess(pid) {
      return pid === livePid ? livePeerProcess(pid) : null;
    },
    async listChildren() {
      return [];
    },
  };
}

async function makeHome(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "peer-reconcile-"));
  const peerHome = path.join(root, ".peer");
  await fs.mkdir(path.join(peerHome, "topics"), { recursive: true });
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return peerHome;
}

async function seedTopic(peerHome, name, { status = "failed" } = {}) {
  const dir = path.join(peerHome, "topics", name);
  await write(path.join(dir, "meta"), "agent=claude\nsession=s1\ncwd=/work/repo\n");
  await write(path.join(dir, "raw", "001-claude.log"), "partial turn output\n");
  if (status === "failed") {
    await write(
      path.join(dir, "state.json"),
      JSON.stringify({ topic: name, status: "waiting", last_rc: 1 }),
    );
  } else {
    await write(
      path.join(dir, "raw", "001-claude.log.answer"),
      "previous answer\n",
    );
    await write(
      path.join(dir, "state.json"),
      JSON.stringify({ topic: name, status: "waiting", last_rc: 0 }),
    );
  }
  return dir;
}

async function startRun({ dir, name, pid = 4242, now = Date.now() }) {
  await write(path.join(dir, "lock", "owner"), `pid=${pid}\ncreated=${now}\n`);
  await write(path.join(dir, "lock", "pid"), `${pid}\n`);
  await write(
    path.join(dir, "lock", "info"),
    "agent=claude\ncwd=/work/repo\ntimeout=1800\nuses=\noutput_mode=stream\n",
  );
  await write(
    path.join(dir, "lock", "phase"),
    `phase=running\nraw_file=001-claude.log\nupdated=${Math.floor(now / 1000)}\n`,
  );
  await write(
    path.join(dir, "state.json"),
    JSON.stringify({ topic: name, status: "running", last_rc: 0 }),
  );
}

async function finishRun({ dir, name }) {
  await fs.rm(path.join(dir, "lock"), { recursive: true, force: true });
  await write(path.join(dir, "raw", "001-claude.log.answer"), "finished\n");
  await write(
    path.join(dir, "state.json"),
    JSON.stringify({ topic: name, status: "waiting", last_rc: 0 }),
  );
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

async function openSse(url, headers = {}) {
  const controller = new AbortController();
  const response = await fetch(url, { signal: controller.signal, headers });
  assert.equal(response.status, 200);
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
  return { nextEvent, close: () => controller.abort() };
}

test("reconcile fingerprints flip cached failed/idle topics back to running and idle when fs.watch drops events", async (t) => {
  const peerHome = await makeHome(t);
  const failedName = "dropped-failed";
  const idleName = "dropped-idle";
  const failedDir = await seedTopic(peerHome, failedName, { status: "failed" });
  const idleDir = await seedTopic(peerHome, idleName, { status: "idle" });

  const store = new PeerStore({
    peerHome,
    procInspector: inspectorFor(),
    watch: true,
    reconcileIntervalMs: 40,
    now: () => new Date(),
  });
  t.after(() => store.close());

  const initial = await store.getOverviewSnapshot();
  const initialByName = new Map(
    initial.payload.topics.map((topic) => [topic.name, topic]),
  );
  assert.equal(initialByName.get(failedName).status, "failed");
  assert.equal(initialByName.get(idleName).status, "idle");

  // Close the real watcher so no filesystem event reaches PeerStore.
  store._closeWatchers();

  await delay(20);
  await startRun({ dir: failedDir, name: failedName });
  await startRun({ dir: idleDir, name: idleName });
  await delay(70);

  const running = await store.getOverviewSnapshot();
  const runningByName = new Map(
    running.payload.topics.map((topic) => [topic.name, topic]),
  );
  assert.equal(runningByName.get(failedName).status, "running");
  assert.equal(runningByName.get(idleName).status, "running");
  assert.equal(running.payload.stats.running, 2);
  assert.equal(running.payload.concurrency.running, 2);
  assert.ok(running.revision > initial.revision);

  await delay(20);
  await finishRun({ dir: failedDir, name: failedName });
  await delay(70);

  const finished = await store.getOverviewSnapshot();
  const finishedByName = new Map(
    finished.payload.topics.map((topic) => [topic.name, topic]),
  );
  assert.equal(finishedByName.get(failedName).status, "idle");
  assert.equal(finishedByName.get(idleName).status, "running");
  assert.equal(finished.payload.stats.running, 1);
});

test("watcher error self-heals with backoff rebuild and forces a full fingerprint reconcile", async (t) => {
  const peerHome = await makeHome(t);
  const name = "watch-error-topic";
  const dir = await seedTopic(peerHome, name, { status: "failed" });

  const store = new PeerStore({
    peerHome,
    procInspector: inspectorFor(),
    watch: true,
    reconcileIntervalMs: 60_000,
    watchRetryBaseMs: 15,
    watchRetryMaxMs: 60,
    now: () => new Date(),
  });
  t.after(() => store.close());

  const initial = await store.getOverviewSnapshot();
  assert.equal(initial.payload.topics[0].status, "failed");
  const oldWatcher = store._watchers[0];
  assert.ok(oldWatcher, "expected an active watcher before injecting error");
  let oldClosed = false;
  const originalClose = oldWatcher.close.bind(oldWatcher);
  oldWatcher.close = () => {
    oldClosed = true;
    return originalClose();
  };

  await delay(20);
  oldWatcher.emit("error", new Error("simulated watcher failure"));
  assert.equal(oldClosed, true);
  assert.equal(store._topicsDirDirty, true);

  await startRun({ dir, name });
  await waitFor(
    () => store._watchers.length === 1 && store._watchers[0] !== oldWatcher,
  );

  const refreshed = await store.getOverviewSnapshot();
  assert.equal(refreshed.payload.topics[0].status, "running");
  assert.ok(refreshed.revision > initial.revision);
});

test("GET /api/overview?force=1 penetrates a stale warm snapshot when watcher events were lost", async (t) => {
  const peerHome = await makeHome(t);
  const name = "force-route-topic";
  const dir = await seedTopic(peerHome, name, { status: "failed" });
  const store = new PeerStore({
    peerHome,
    procInspector: inspectorFor(),
    watch: true,
    reconcileIntervalMs: 60_000,
    now: () => new Date(),
  });
  t.after(() => store.close());
  const server = createServer({
    store,
    peerHome,
    overviewIntervalMs: 50,
    heartbeatMs: 5000,
    peerSh: "/missing/peer.sh",
    procInspector: inspectorFor(),
  });
  const address = await listen(server);
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      }),
  );
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const first = await (await fetch(`${baseUrl}/api/overview`)).json();
  assert.equal(first.topics[0].status, "failed");

  store._closeWatchers();
  await delay(20);
  await startRun({ dir, name });

  const stale = await (await fetch(`${baseUrl}/api/overview`)).json();
  assert.equal(stale.topics[0].status, "failed");
  assert.equal(stale.revision, first.revision);

  const forced = await (await fetch(`${baseUrl}/api/overview?force=1`)).json();
  assert.equal(forced.topics[0].status, "running");
  assert.ok(forced.revision > first.revision);
});

test("overview snapshot timeout rejects and releases _overviewInFlight for the next compute", async (t) => {
  const peerHome = await makeHome(t);
  const name = "hung-inspect-topic";
  const dir = await seedTopic(peerHome, name, { status: "idle" });
  await startRun({ dir, name });

  const store = new PeerStore({
    peerHome,
    procInspector: {
      inspectProcess() {
        return new Promise(() => {});
      },
      async listChildren() {
        return [];
      },
    },
    overviewTimeoutMs: 150,
    now: () => new Date(),
  });
  t.after(() => store.close());

  await assert.rejects(
    () => store.getOverviewSnapshot(),
    (error) => error.code === "OVERVIEW_TIMEOUT" && error.statusCode === 504,
  );
  assert.equal(store._overviewInFlight, null);

  store.overviewTimeoutMs = 5_000;
  store.procInspector = inspectorFor();
  const recovered = await store.getOverviewSnapshot();
  assert.equal(recovered.payload.topics[0].status, "running");
});

test("overview SSE falls back to a full overview when Last-Event-ID fell out of the patch ring", async (t) => {
  const peerHome = await makeHome(t);
  const name = "ring-topic";
  const dir = await seedTopic(peerHome, name, { status: "idle" });
  const store = new PeerStore({
    peerHome,
    procInspector: inspectorFor(),
    now: () => new Date(),
  });
  t.after(() => store.close());

  await store.getOverviewSnapshot();
  for (let index = 1; index <= 40; index += 1) {
    await write(
      path.join(dir, "state.json"),
      JSON.stringify({
        topic: name,
        status: "waiting",
        last_rc: 0,
        summary: `revision ${index}`,
      }),
    );
    await store.getOverviewSnapshot();
  }
  const latest = await store.getOverviewSnapshot();
  assert.equal(latest.revision, 41);
  assert.equal(store.getPatchFramesSince(1, latest.revision), null);

  const server = createServer({
    store,
    peerHome,
    overviewIntervalMs: 60_000,
    heartbeatMs: 60_000,
    peerSh: "/missing/peer.sh",
    procInspector: inspectorFor(),
  });
  const address = await listen(server);
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      }),
  );
  const stream = await openSse(
    `http://127.0.0.1:${address.port}/api/events?mode=patch`,
    { "Last-Event-ID": `${store.bootId}:1` },
  );
  try {
    const first = await stream.nextEvent();
    assert.equal(first.event, "overview");
    assert.equal(first.data.revision, latest.revision);
    assert.equal(
      first.data.topics.find((topic) => topic.name === name).summary,
      "revision 40",
    );
  } finally {
    stream.close();
  }
});

test("external worktree removal and branch deletion reconcile topic out of unmerged within reconcile ticks", async (t) => {
  const peerHome = await makeHome(t);
  const repo = await makeWorktreeRepo(t);
  const topic = "main-topic.b1-auto";
  const branch = "peer/main-topic.b1-auto";
  const worktreePath = path.join(peerHome, "worktrees", topic);
  await seedWorktreeTopic(peerHome, repo, { topic, branch, worktreePath });

  const store = new PeerStore({
    peerHome,
    procInspector: inspectorFor(),
    watch: true,
    reconcileIntervalMs: 40,
    now: () => new Date(),
  });
  t.after(() => store.close());

  const initial = await store.getOverviewSnapshot();
  const findTopic = (snapshot) =>
    snapshot.payload.topics.find((item) => item.name === topic);
  assert.equal(findTopic(initial).status, "unmerged");
  assert.equal(findTopic(initial).worktreeState, "pending");
  assert.equal(findTopic(initial).worktreePath, worktreePath);

  // External removal of only the worktree keeps the branch: still pending code, not hidden.
  gitSync(repo, ["worktree", "remove", worktreePath]);
  await delay(70);
  const branchOnly = await store.getOverviewSnapshot();
  assert.equal(findTopic(branchOnly).status, "unmerged");
  assert.equal(findTopic(branchOnly).worktreeState, "branch-only");
  assert.equal(findTopic(branchOnly).worktreePath, null);
  assert.equal(findTopic(branchOnly).worktreeBranch, branch);
  assert.ok(branchOnly.revision > initial.revision);

  // Deleting the branch too makes the metadata orphaned: no ghost unmerged/active cluster.
  gitSync(repo, ["branch", "-D", branch]);
  await delay(70);
  const orphaned = await store.getOverviewSnapshot();
  assert.equal(findTopic(orphaned).status, "idle");
  assert.equal(findTopic(orphaned).worktreeState, "orphaned");
  assert.equal(findTopic(orphaned).worktreePath, null);
  assert.equal(findTopic(orphaned).worktreeBranch, null);
  assert.ok(orphaned.revision > branchOnly.revision);
});

test("forceReconcile invalidates a warm worktree probe cache before the TTL expires", async (t) => {
  const peerHome = await makeHome(t);
  const repo = await makeWorktreeRepo(t);
  const topic = "main-topic.b1-force";
  const branch = "peer/main-topic.b1-force";
  const worktreePath = path.join(peerHome, "worktrees", topic);
  await seedWorktreeTopic(peerHome, repo, { topic, branch, worktreePath });

  const store = new PeerStore({
    peerHome,
    procInspector: inspectorFor(),
    watch: true,
    reconcileIntervalMs: 60_000,
    worktreeProbeTtlMs: 60_000,
    now: () => new Date(),
  });
  t.after(() => store.close());

  const initial = await store.getOverviewSnapshot();
  const findTopic = (snapshot) =>
    snapshot.payload.topics.find((item) => item.name === topic);
  assert.equal(findTopic(initial).worktreeState, "pending");

  gitSync(repo, ["worktree", "remove", worktreePath]);
  gitSync(repo, ["branch", "-D", branch]);
  store.forceReconcile();
  const refreshed = await store.getOverviewSnapshot();
  assert.equal(findTopic(refreshed).status, "idle");
  assert.equal(findTopic(refreshed).worktreeState, "orphaned");
});

test("orphaned worktree topics are not re-probed on every reconcile tick", async (t) => {
  const peerHome = await makeHome(t);
  const repo = await makeWorktreeRepo(t);
  const topic = "main-topic.b1-orphan";
  const branch = "peer/main-topic.b1-orphan";
  const worktreePath = path.join(peerHome, "worktrees", topic);
  await seedWorktreeTopic(peerHome, repo, { topic, branch, worktreePath });

  const baseProber = createWorktreeProber({ ttlMs: 5000 });
  let probeCalls = 0;
  const countingProber = {
    probe(input) {
      probeCalls += 1;
      return baseProber.probe(input);
    },
    invalidate() {
      baseProber.invalidate();
    },
  };
  const store = new PeerStore({
    peerHome,
    procInspector: inspectorFor(),
    worktreeProber: countingProber,
    watch: true,
    reconcileIntervalMs: 40,
    now: () => new Date(),
  });
  t.after(() => store.close());

  const initial = await store.getOverviewSnapshot();
  const findTopic = (snapshot) =>
    snapshot.payload.topics.find((item) => item.name === topic);
  assert.equal(findTopic(initial).status, "unmerged");
  assert.equal(probeCalls, 1);

  gitSync(repo, ["worktree", "remove", worktreePath]);
  gitSync(repo, ["branch", "-D", branch]);
  await delay(70);
  const orphaned = await store.getOverviewSnapshot();
  assert.equal(findTopic(orphaned).status, "idle");
  assert.equal(findTopic(orphaned).worktreeState, "orphaned");
  assert.equal(probeCalls, 2);

  const revision = orphaned.revision;
  await delay(220);
  const settled = await store.getOverviewSnapshot();
  assert.equal(probeCalls, 2);
  assert.equal(settled.revision, revision);
});

test("ops POST invalidates the worktree probe cache and forces reconcile", async (t) => {
  const peerHome = await makeHome(t);
  const name = "ops-probe-topic";
  const dir = await seedTopic(peerHome, name, { status: "idle" });
  const now = Date.now();
  await startRun({ dir, name, pid: 4242, now });

  const procInspector = {
    async inspectProcess(pid) {
      if (pid !== 4242) return null;
      return {
        alive: true,
        pid,
        stat: "S",
        command: "bash /tmp/peer.sh ask ops-probe-topic",
        elapsedSec: 10,
        etime: "00:10",
      };
    },
    async listChildren() {
      return [];
    },
  };
  const store = new PeerStore({
    peerHome,
    procInspector,
    now: () => new Date(now),
  });
  t.after(() => store.close());
  let invalidated = 0;
  const originalInvalidate = store.worktreeProber.invalidate.bind(
    store.worktreeProber,
  );
  store.worktreeProber.invalidate = () => {
    invalidated += 1;
    originalInvalidate();
  };
  let forced = 0;
  const originalForce = store.forceReconcile.bind(store);
  store.forceReconcile = () => {
    forced += 1;
    originalForce();
  };

  const server = createServer({
    store,
    peerHome,
    overviewIntervalMs: 60_000,
    heartbeatMs: 60_000,
    peerSh: "/missing/peer.sh",
    procInspector,
    signalProcess: () => true,
  });
  const address = await listen(server);
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      }),
  );

  const response = await fetch(
    `http://127.0.0.1:${address.port}/api/ops/stop-round`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "peer-dashboard",
        "X-Peer-Dashboard-Op": "1",
      },
      body: JSON.stringify({ topic: name }),
    },
  );
  assert.equal(response.status, 200);
  assert.equal(forced, 1);
  assert.ok(invalidated >= 1);
  assert.equal(store._worktreeReconcileDirty, true);
});

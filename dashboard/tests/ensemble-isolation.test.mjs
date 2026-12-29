import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { PeerStore } from "../src/peer-store.mjs";
import { createServer } from "../src/server.mjs";
import {
  isEnsembleManagedCwd,
  isEnsembleManagedScope,
  isEnsembleManagedTopic,
  isEnsembleManagedTopicName,
} from "../src/store-parsers.mjs";
import { TopicSummarizer } from "../src/topic-summarizer.mjs";

const OPS_HEADERS = {
  "Content-Type": "application/json",
  "X-Requested-With": "peer-dashboard",
  "X-Peer-Dashboard-Op": "1",
};

async function write(filePath, content = "") {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content);
}

async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function makeTempHome(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "peer-ensemble-isolation-"));
  const peerHome = path.join(root, ".peer");
  await fs.mkdir(path.join(peerHome, "topics"), { recursive: true });
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, peerHome };
}

async function writeTopic(
  peerHome,
  name,
  {
    agent = "claude",
    cwd = "/work/repo",
    status = "done",
    usage = null,
    goal = "",
    parent = null,
    raw = null,
  } = {},
) {
  const dir = path.join(peerHome, "topics", name);
  await write(
    path.join(dir, "meta"),
    `agent=${agent}\nsession=session-${name}\ncwd=${cwd}\ncreated=2026-12-24 10:00:00 CST\n`,
  );
  const state = {
    topic: name,
    agent,
    cwd,
    status,
    last_rc: 0,
    turns: 1,
    goal,
  };
  if (usage) state.usage = usage;
  await write(path.join(dir, "state.json"), JSON.stringify(state));
  await write(
    path.join(dir, "raw", `001-${agent}.log`),
    raw ?? `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: goal || name }] } })}\n`,
  );
  await write(path.join(dir, "raw", `001-${agent}.log.answer`), "done\n");
  if (parent) await write(path.join(dir, "parent"), `${parent}\n`);
  return dir;
}

async function writeScope(peerHome, scope, topics = [], current = {}) {
  const dir = path.join(peerHome, "current", scope);
  await write(path.join(dir, ".topics"), `${topics.join("\n")}\n`);
  for (const [key, value] of Object.entries(current)) {
    await write(path.join(dir, key), `${value}\n`);
  }
}

async function writeResourceLock(peerHome, resource, topic) {
  const dir = path.join(peerHome, "res", resource);
  await write(path.join(dir, "topic"), `${topic}\n`);
}

async function createDeadlock(peerHome, name, token) {
  const dir = await writeTopic(peerHome, name, {
    agent: "codex",
    cwd: `/work/${name}`,
    status: "running",
    goal: `deadlock ${name}`,
  });
  await write(
    path.join(dir, "lock", "info"),
    `agent=codex\ncwd=/work/${name}\nuses=deploy\n`,
  );
  await write(path.join(dir, "lock", "pid"), "999999\n");
  await write(path.join(dir, "lock", "round"), `sid=9002\ntoken=${token}\n`);
  await write(path.join(peerHome, "rounds", token), "");
  const old = new Date(Date.now() - 2 * 3600 * 1000);
  await fs.utimes(path.join(dir, "lock"), old, old);
  return dir;
}

async function startServer(t, options = {}) {
  const { peerHome } = await makeTempHome(t);
  const publicDir = path.join(peerHome, "..", "public");
  await fs.mkdir(publicDir, { recursive: true });
  await write(path.join(publicDir, "index.html"), "<h1>dashboard</h1>\n");
  const store =
    options.store ||
    new PeerStore({
      peerHome,
      watch: false,
      procInspector: {
        async inspectProcess() {
          return null;
        },
        async listChildren() {
          return [];
        },
      },
    });
  const server = createServer({
    store,
    peerHome,
    publicDir,
    peerSh: "/definitely/missing/peer.sh",
    overviewIntervalMs: 40,
    streamIntervalMs: 25,
    heartbeatMs: 5000,
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address();
  t.after(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
  });
  return { peerHome, store, server, baseUrl: `http://127.0.0.1:${port}` };
}

test("ensemble predicates match topic names, worktree cwds and scopes", () => {
  assert.equal(isEnsembleManagedTopicName("ens-run_012ef44a"), true);
  assert.equal(isEnsembleManagedTopicName("claude-20261224-100000"), false);
  assert.equal(isEnsembleManagedTopicName(null), false);

  assert.equal(
    isEnsembleManagedCwd("/Users/expo/.ensemble/worktrees/run_d042bdb9"),
    true,
  );
  assert.equal(
    isEnsembleManagedCwd("C:\\Users\\expo\\.ensemble\\worktrees\\run_x"),
    true,
  );
  assert.equal(isEnsembleManagedCwd("/Users/expo/ai-home/repos/agent-peer"), false);
  assert.equal(isEnsembleManagedCwd(""), false);

  assert.equal(isEnsembleManagedScope("ensemble-run_012ef44a"), true);
  assert.equal(isEnsembleManagedScope("ensemble-team-1"), true);
  assert.equal(isEnsembleManagedScope("agy-10de8786"), false);
  assert.equal(isEnsembleManagedScope("claude"), false);

  assert.equal(
    isEnsembleManagedTopic("claude-legacy", "/x/.ensemble/worktrees/run_1"),
    true,
  );
  assert.equal(isEnsembleManagedTopic("claude-legacy", "/x/repo"), false);
});

test("overview snapshot excludes ensemble topics, scopes, locks and usage end to end", async (t) => {
  const { peerHome } = await makeTempHome(t);
  await writeTopic(peerHome, "claude-20261224-100000", {
    status: "done",
    usage: {
      turns: 2,
      input_tokens: 60,
      output_tokens: 40,
      cost_usd: 0.5,
    },
    goal: "normal peer work",
  });
  await writeTopic(peerHome, "ens-run_aaa111", {
    status: "running",
    cwd: "/Users/expo/.ensemble/worktrees/run_d042bdb9",
    usage: {
      turns: 9,
      input_tokens: 9000,
      output_tokens: 1000,
      cost_usd: 9,
    },
    goal: "ensemble worker",
  });
  await writeTopic(peerHome, "claude-legacy-ens", {
    status: "running",
    cwd: "/Users/expo/.ensemble/worktrees/run_legacy",
    usage: {
      turns: 4,
      input_tokens: 7000,
      output_tokens: 1000,
      cost_usd: 7,
    },
    goal: "legacy cwd mirror",
  });

  await writeScope(
    peerHome,
    "ensemble-run_aaa111",
    ["ens-run_aaa111"],
    { claude: "ens-run_aaa111" },
  );
  await writeScope(peerHome, "ensemble-other", ["ens-run_aaa111"]);
  await writeScope(
    peerHome,
    "agy-10de8786",
    ["claude-20261224-100000"],
    { claude: "claude-20261224-100000" },
  );
  await writeResourceLock(peerHome, "deploy.guard", "ens-run_aaa111");
  await writeResourceLock(peerHome, "normal.guard", "claude-20261224-100000");

  const store = new PeerStore({ peerHome, watch: false });
  const overview = await store.getOverview();

  assert.deepEqual(
    overview.topics.map((topic) => topic.name),
    ["claude-20261224-100000"],
  );
  assert.equal(overview.stats.totalTopics, 1);
  assert.equal(overview.stats.running, 0);
  assert.equal(overview.stats.stalled, 0);
  assert.deepEqual(overview.stats.byAgent, { claude: 1 });
  assert.equal(overview.stats.usage.totalTokens, 100);
  assert.equal(overview.stats.usage.costUsd, 0.5);
  assert.deepEqual(
    overview.scopes.map((entry) => entry.scope),
    ["agy-10de8786"],
  );
  assert.deepEqual(
    overview.locks.map((lock) => lock.resource),
    ["normal.guard"],
  );
  assert.deepEqual([...store._activeTopics], []);

  // Direct per-topic reads and raw/stream surfaces reject ensemble topics as 404.
  await assert.rejects(
    () => store.getTopic("ens-run_aaa111"),
    (error) => error.code === "TOPIC_NOT_FOUND" && error.statusCode === 404,
  );
  await assert.rejects(
    () => store.getTopic("claude-legacy-ens"),
    (error) => error.code === "TOPIC_NOT_FOUND" && error.statusCode === 404,
  );
  await assert.rejects(
    () => store.getRaw("ens-run_aaa111", "001-claude.log"),
    (error) => error.code === "TOPIC_NOT_FOUND" && error.statusCode === 404,
  );
  await assert.rejects(
    () => store.latestLogFile("ens-run_aaa111"),
    (error) => error.code === "TOPIC_NOT_FOUND" && error.statusCode === 404,
  );
});

test("snapshot builder defensively drops injected ensemble topics, scopes and locks", async (t) => {
  const { peerHome } = await makeTempHome(t);
  await writeTopic(peerHome, "claude-20261224-100000", {
    status: "running",
    usage: { turns: 1, input_tokens: 10, output_tokens: 5, cost_usd: 0.1 },
  });
  const store = new PeerStore({ peerHome, watch: false });
  const normal = { ...(await store.getOverview()).topics[0], status: "running" };
  const injectedEnsemble = {
    ...normal,
    name: "ens-run_injected",
    cwd: "/Users/expo/.ensemble/worktrees/run_injected",
    status: "running",
    usage: { ...normal.usage, turns: 50, totalTokens: 5000, costUsd: 5 },
  };
  const injectedCwd = {
    ...normal,
    name: "claude-cwd-mirror",
    cwd: "/Users/expo/.ensemble/worktrees/run_mirror",
    status: "stalled",
  };
  const snapshot = store._buildOverviewSnapshot(
    [normal, injectedEnsemble, injectedCwd],
    {},
    [
      { resource: "deploy.guard", pid: null, alive: false, topic: "ens-run_injected" },
      { resource: "ok.guard", pid: null, alive: false, topic: "claude-20261224-100000" },
    ],
    [
      { scope: "ensemble-run_injected", lastAgent: "claude", current: {} },
      { scope: "agy-ok", lastAgent: "claude", current: {} },
    ],
  );
  assert.deepEqual(
    snapshot.payload.topics.map((topic) => topic.name),
    ["claude-20261224-100000"],
  );
  assert.equal(snapshot.payload.stats.totalTopics, 1);
  assert.equal(snapshot.payload.stats.running, 1);
  assert.equal(snapshot.payload.stats.stalled, 0);
  assert.equal(snapshot.payload.stats.usage.totalTokens, 15);
  assert.deepEqual(
    snapshot.payload.scopes.map((entry) => entry.scope),
    ["agy-ok"],
  );
  assert.deepEqual(
    snapshot.payload.locks.map((lock) => lock.resource),
    ["ok.guard"],
  );
  assert.deepEqual([...store._activeTopics], ["claude-20261224-100000"]);
});

test("disk index v10 cache is retired to v12 and never resurrects ensemble entries", async (t) => {
  const { peerHome } = await makeTempHome(t);
  const normalDir = await writeTopic(peerHome, "claude-20261224-100000", {
    status: "done",
    usage: { turns: 1, input_tokens: 12, output_tokens: 8 },
    goal: "fresh title",
  });
  const ensDir = await writeTopic(peerHome, "ens-run_old", {
    status: "done",
    cwd: "/Users/expo/.ensemble/worktrees/run_old",
    goal: "old ensemble",
  });
  const normalStat = await fs.stat(normalDir);
  const ensStat = await fs.stat(ensDir);
  const v10Entries = {
    "claude-20261224-100000": {
      summary: {
        name: "claude-20261224-100000",
        status: "done",
        displayTitle: "STALE V10 TITLE",
        cwd: "/work/repo",
        usage: null,
      },
      dirMtimeMs: normalStat.mtimeMs,
      rawMtimeMs: 0,
      aiMtimeMs: 0,
      filesStamp: "stale",
    },
    "ens-run_old": {
      summary: {
        name: "ens-run_old",
        status: "done",
        displayTitle: "OLD ENSEMBLE",
        cwd: "/Users/expo/.ensemble/worktrees/run_old",
        usage: null,
      },
      dirMtimeMs: ensStat.mtimeMs,
      rawMtimeMs: 0,
      aiMtimeMs: 0,
      filesStamp: "stale",
    },
  };
  await write(
    path.join(peerHome, "cache", "overview-index-v2.json"),
    JSON.stringify({ version: 10, summariesDirMtimeMs: 0, entries: v10Entries }),
  );

  const store = new PeerStore({ peerHome, watch: true });
  t.after(() => store.close());
  await store._loadDiskIndexOnce();
  assert.equal(store._diskIndexEntries, null);

  const snapshot = await store.getOverviewSnapshot();
  assert.deepEqual(
    snapshot.payload.topics.map((topic) => topic.name),
    ["claude-20261224-100000"],
  );
  assert.notEqual(
    snapshot.payload.topics[0].displayTitle,
    "STALE V10 TITLE",
  );
  assert.equal(store._diskIndexEntries["ens-run_old"], undefined);

  // v12 cache that still contains an ensemble entry is filtered on load.
  const v12Store = new PeerStore({ peerHome, watch: true });
  t.after(() => v12Store.close());
  const ensStat2 = await fs.stat(ensDir);
  await write(
    path.join(peerHome, "cache", "overview-index-v2.json"),
    JSON.stringify({
      version: 12,
      summariesDirMtimeMs: 0,
      entries: {
        "ens-run_sneaky": {
          summary: {
            name: "ens-run_sneaky",
            status: "done",
            cwd: "/Users/expo/.ensemble/worktrees/run_sneaky",
          },
          dirMtimeMs: ensStat2.mtimeMs,
          rawMtimeMs: 0,
          aiMtimeMs: 0,
          filesStamp: "",
        },
        "claude-cwd-mirror": {
          summary: {
            name: "claude-cwd-mirror",
            status: "done",
            cwd: "/Users/expo/.ensemble/worktrees/run_mirror",
          },
          dirMtimeMs: 0,
          rawMtimeMs: 0,
          aiMtimeMs: 0,
          filesStamp: "",
        },
      },
    }),
  );
  await v12Store._loadDiskIndexOnce();
  assert.deepEqual(Object.keys(v12Store._diskIndexEntries), []);

  // Fresh cold scan writes version 12 cache without any ensemble entries.
  const writer = new PeerStore({ peerHome, watch: true });
  t.after(() => writer.close());
  await writer.getOverviewSnapshot();
  const cachePath = path.join(peerHome, "cache", "overview-index-v2.json");
  const deadline = Date.now() + 4000;
  let persisted = null;
  while (Date.now() < deadline) {
    try {
      const parsed = JSON.parse(await fs.readFile(cachePath, "utf8"));
      if (
        parsed.version === 12 &&
        Object.hasOwn(parsed.entries, "claude-20261224-100000")
      ) {
        persisted = parsed;
        break;
      }
    } catch {
      // keep polling until debounce flush completes
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(persisted, "disk index v12 cache was not flushed");
  assert.equal(persisted.version, 12);
  assert.equal(Object.hasOwn(persisted.entries, "ens-run_old"), false);
});

test("orchestration family discovery skips ensemble members and rejects ensemble roots", async (t) => {
  const { peerHome } = await makeTempHome(t);
  await writeTopic(peerHome, "root-peer", { status: "done", goal: "root" });
  await write(path.join(peerHome, "topics", "root-peer", "branches"), "root-peer.b1\nens-run_child\n");
  await writeTopic(peerHome, "root-peer.b1", {
    status: "done",
    parent: "root-peer",
    goal: "branch",
  });
  await writeTopic(peerHome, "ens-run_child", {
    status: "running",
    parent: "root-peer",
    cwd: "/Users/expo/.ensemble/worktrees/run_child",
    goal: "ensemble child",
  });
  await writeTopic(peerHome, "ens-run_root", {
    status: "running",
    goal: "ensemble root",
  });

  const store = new PeerStore({ peerHome, watch: false });
  const orchestration = await store.getOrchestration("root-peer");
  assert.deepEqual(
    orchestration.nodes.map((node) => node.name).sort(),
    ["root-peer", "root-peer.b1"],
  );
  assert.equal(
    orchestration.timeline.some((item) => item.topic.startsWith("ens-run_")),
    false,
  );
  await assert.rejects(
    () => store.getOrchestration("ens-run_root"),
    (error) => error.code === "TOPIC_NOT_FOUND" && error.statusCode === 404,
  );
  await assert.rejects(
    () => store.getOrchestrationSnapshot("ens-run_child"),
    (error) => error.code === "TOPIC_NOT_FOUND" && error.statusCode === 404,
  );

  await writeTopic(peerHome, "claude-orphan-branch", {
    status: "done",
    parent: "ens-run_root",
    goal: "orphan",
  });
  assert.equal(
    await store.resolveRootTopic("claude-orphan-branch"),
    "claude-orphan-branch",
  );
});

test("HTTP routes reject ensemble topics and GC all=true never clears their deadlocked locks", async (t) => {
  const context = await startServer(t);
  const { peerHome, baseUrl } = context;
  await writeTopic(peerHome, "claude-normal", { status: "done", goal: "normal" });
  const normalDead = await createDeadlock(peerHome, "deadlock-normal", "tok-normal");
  const ensDead = await createDeadlock(
    peerHome,
    "ens-run_deadlock",
    "tok-ens",
  );
  const ensRaw = path.join(peerHome, "topics", "ens-run_deadlock", "raw", "001-codex.log");

  const read = await fetch(`${baseUrl}/api/topics/ens-run_deadlock`);
  assert.equal(read.status, 404);
  assert.equal((await read.json()).code, "TOPIC_NOT_FOUND");

  const raw = await fetch(
    `${baseUrl}/api/topics/ens-run_deadlock/raw?file=001-codex.log`,
  );
  assert.equal(raw.status, 404);

  const orch = await fetch(`${baseUrl}/api/topics/ens-run_deadlock/orchestration`);
  assert.equal(orch.status, 404);

  const stream = await fetch(
    `${baseUrl}/api/topics/ens-run_deadlock/stream?file=001-codex.log`,
  );
  assert.equal(stream.status, 404);

  const stop = await fetch(`${baseUrl}/api/ops/stop-round`, {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({ topic: "ens-run_deadlock" }),
  });
  assert.equal(stop.status, 404);

  const ask = await fetch(`${baseUrl}/api/ops/ask`, {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({ topic: "ens-run_deadlock", message: "hi" }),
  });
  assert.equal(ask.status, 404);

  const single = await fetch(`${baseUrl}/api/ops/clear-deadlock`, {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({ topic: "ens-run_deadlock" }),
  });
  assert.equal(single.status, 404);
  assert.equal(await pathExists(path.join(ensDead, "lock")), true);

  const explicit = await fetch(`${baseUrl}/api/ops/clear-deadlock`, {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({ topics: ["ens-run_deadlock"] }),
  });
  assert.equal(explicit.status, 200);
  const explicitResult = await explicit.json();
  assert.deepEqual(explicitResult.cleared, []);
  assert.deepEqual(
    explicitResult.skipped.map((item) => [item.topic, item.code]),
    [["ens-run_deadlock", "TOPIC_NOT_FOUND"]],
  );
  assert.equal(await pathExists(path.join(ensDead, "lock")), true);

  const all = await fetch(`${baseUrl}/api/ops/clear-deadlock`, {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({ all: true }),
  });
  assert.equal(all.status, 200);
  const allResult = await all.json();
  assert.deepEqual(allResult.cleared, ["deadlock-normal"]);
  assert.equal(await pathExists(path.join(normalDead, "lock")), false);
  assert.equal(await pathExists(path.join(ensDead, "lock")), true);
  assert.equal(await pathExists(ensRaw), true);

  const overview = await (await fetch(`${baseUrl}/api/overview`)).json();
  assert.deepEqual(
    overview.topics.map((topic) => topic.name).sort(),
    ["claude-normal", "deadlock-normal"],
  );
});

test("watch events for ensemble topics and scopes never dirty the pure peer index", async (t) => {
  const { peerHome } = await makeTempHome(t);
  const store = new PeerStore({ peerHome, watch: false });
  store._watching = true;
  store._topicsDirDirty = false;
  store._metaDirty = false;
  store._handleWatchEvent("change", "topics/ens-run_aaa/state.json");
  store._handleWatchEvent("rename", "topics/ens-run_aaa");
  store._handleWatchEvent("change", "cache/summaries/ens-run_aaa.json");
  store._handleWatchEvent("change", "current/ensemble-run_aaa/claude");
  store._handleWatchEvent("change", "current/ensemble-other/.topics");
  assert.equal(store._dirtyTopics.size, 0);
  assert.equal(store._topicsDirDirty, false);
  assert.equal(store._metaDirty, false);

  store._handleWatchEvent("change", "topics/claude-20261224-100000/state.json");
  store._handleWatchEvent("change", "current/agy-10de8786/claude");
  assert.equal(store._dirtyTopics.has("claude-20261224-100000"), true);
  assert.equal(store._metaDirty, true);
});

test("topic summarizer queue rejects ensemble topic names even when enabled", async () => {
  const summarizer = new TopicSummarizer({
    peerHome: "/tmp/peer-unused-home",
    store: { getOverview: async () => ({ topics: [] }) },
    enabled: true,
    fetch: async () => {
      throw new Error("must not fetch for filtered topics");
    },
  });
  assert.deepEqual(summarizer.enqueue(["ens-run_aaa", "claude-20261224-100000"]), [
    "claude-20261224-100000",
  ]);
  summarizer.close();
});

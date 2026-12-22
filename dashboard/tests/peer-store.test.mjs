import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  IncrementalLogParser,
  detectAgent,
  parseLogText,
} from "../src/log-parser.mjs";
import {
  PeerStore,
  STALLED_THRESHOLD_SEC,
  isPeerScriptCommand,
  parsePlanMarkdown,
  parseTranscript,
  parseUsageJsonl,
} from "../src/peer-store.mjs";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "peer-dashboard-store-"));
  const peerHome = path.join(root, ".peer");
  await fs.mkdir(path.join(peerHome, "topics"), { recursive: true });
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, peerHome };
}

async function write(filePath, content = "") {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content);
}

async function setMtime(filePath, milliseconds) {
  const date = new Date(milliseconds);
  await fs.utimes(filePath, date, date);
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

function runningProcess(command = "bash /tmp/peer.sh ask topic-1") {
  return {
    alive: true,
    stat: "S",
    command,
    elapsedSec: 120,
    etime: "02:00",
  };
}

test("optional meta derives agent/cwd and preserves null unknown fields", async (t) => {
  const { peerHome } = await fixture(t);
  const now = Date.now();
  const topicDir = path.join(peerHome, "topics", "turn-one");
  await write(
    path.join(topicDir, "lock", "info"),
    "agent=qoder\ncwd=/work/repos/example\ntimeout=1800\nuses=\n",
  );
  await write(path.join(topicDir, "raw", "001-qoder.log"), "hello from qoder\n");
  await write(path.join(topicDir, "raw", "001-qoder.log.answer"), "answer\n");
  await setMtime(path.join(topicDir, "lock"), now - 5_000);

  const store = new PeerStore({
    peerHome,
    now: () => new Date(now),
    procInspector: inspectorFor(),
  });
  const detail = await store.getTopic("turn-one");

  assert.equal(detail.topic.metaMissing, true);
  assert.equal(detail.topic.agent, "qoder");
  assert.equal(detail.topic.cwd, "/work/repos/example");
  assert.equal(detail.topic.repoName, "example");
  assert.equal(detail.topic.session, null);
  assert.equal(detail.topic.created, null);
  assert.equal(detail.topic.status, "idle");
  assert.equal(detail.rounds[0].agent, "qoder");
  assert.equal(detail.rounds[0].hasAnswer, true);
});

test("dead pid in an old lock is deadlock, even when the branch is merged", async (t) => {
  const { peerHome } = await fixture(t);
  const now = Date.now();
  const topicDir = path.join(peerHome, "topics", "stale-branch");
  await write(path.join(topicDir, "meta"), "agent=codex\nsession=s1\ncwd=/work/a\n");
  await write(path.join(topicDir, "parent"), "main-topic\n");
  await write(path.join(topicDir, "merged"), "2026-11-25 10:00:00 CST\n");
  await write(path.join(topicDir, "lock", "pid"), "9001\n");
  await write(path.join(topicDir, "lock", "info"), "agent=codex\ncwd=/work/a\n");
  await setMtime(path.join(topicDir, "lock"), now - 120_000);

  const store = new PeerStore({
    peerHome,
    now: () => new Date(now),
    procInspector: inspectorFor(),
  });
  const detail = await store.getTopic("stale-branch");

  assert.equal(detail.topic.status, "deadlock");
  assert.equal(detail.topic.running, null);
  assert.equal(detail.topic.deadlock.pid, 9001);
  assert.ok(detail.topic.deadlock.lockAgeSec >= 60);
});

test("missing pid becomes deadlock only after the 60 second grace", async (t) => {
  const { peerHome } = await fixture(t);
  const now = Date.now();
  const youngDir = path.join(peerHome, "topics", "young-lock");
  const oldDir = path.join(peerHome, "topics", "old-lock");
  await write(path.join(youngDir, "meta"), "agent=codex\nsession=s1\ncwd=/work/a\n");
  await write(path.join(oldDir, "meta"), "agent=codex\nsession=s2\ncwd=/work/a\n");
  await fs.mkdir(path.join(youngDir, "lock"), { recursive: true });
  await fs.mkdir(path.join(oldDir, "lock"), { recursive: true });
  await setMtime(path.join(youngDir, "lock"), now - 30_000);
  await setMtime(path.join(oldDir, "lock"), now - 61_000);

  const store = new PeerStore({
    peerHome,
    now: () => new Date(now),
    procInspector: inspectorFor(),
  });
  const young = await store.getTopic("young-lock");
  const old = await store.getTopic("old-lock");

  assert.notEqual(young.topic.status, "deadlock");
  assert.equal(young.topic.deadlock, null);
  assert.equal(old.topic.status, "deadlock");
  assert.equal(old.topic.deadlock.pid, null);
});

test("live peer.sh round stalls after 300 seconds without a log update", async (t) => {
  const { peerHome } = await fixture(t);
  const now = Date.now();
  const topicDir = path.join(peerHome, "topics", "running-topic");
  await write(
    path.join(topicDir, "meta"),
    "agent=codex\nsession=s1\ncwd=/work/running\n",
  );
  await write(path.join(topicDir, "lock", "pid"), "9002\n");
  await write(
    path.join(topicDir, "lock", "info"),
    "agent=codex\ncwd=/work/running\ntimeout=1800\nuses=deploy,phone\n",
  );
  await write(
    path.join(topicDir, "lock", "round"),
    "sid=9004\ntoken=round-token\n",
  );
  const logPath = path.join(topicDir, "raw", "001-codex.log");
  await write(logPath, '{"type":"turn.started"}\n');
  await setMtime(logPath, now - (STALLED_THRESHOLD_SEC + 30) * 1000);
  const child = {
    pid: 9005,
    stat: "S",
    etime: "00:20",
    command: "node worker.mjs",
  };

  const store = new PeerStore({
    peerHome,
    now: () => new Date(now),
    procInspector: inspectorFor({
      processes: {
        9002: runningProcess(
          "bash /tmp/peer.sh ask running-topic --agent codex",
        ),
      },
      children: { 9004: [child] },
    }),
  });
  const detail = await store.getTopic("running-topic");

  assert.equal(detail.topic.status, "stalled");
  assert.equal(detail.topic.running.alive, true);
  assert.equal(detail.topic.running.stalled, true);
  assert.ok(detail.topic.running.lastLogAgeSec >= STALLED_THRESHOLD_SEC);
  assert.deepEqual(detail.topic.running.uses, ["deploy", "phone"]);
  assert.deepEqual(detail.topic.running.children, [child]);
});

test("live peer.sh round under threshold is running and counted by concurrency", async (t) => {
  const { peerHome } = await fixture(t);
  const now = Date.now();
  const topicDir = path.join(peerHome, "topics", "recent-topic");
  await write(path.join(topicDir, "meta"), "agent=codex\nsession=s1\ncwd=/work/r\n");
  await write(path.join(topicDir, "lock", "pid"), "9100\n");
  await write(path.join(topicDir, "lock", "info"), "agent=codex\ncwd=/work/r\n");
  await write(path.join(topicDir, "lock", "round"), "sid=9101\ntoken=t\n");
  const logPath = path.join(topicDir, "raw", "001-codex.log");
  await write(logPath, '{"type":"turn.started"}\n');
  await setMtime(logPath, now - 5_000);

  const store = new PeerStore({
    peerHome,
    now: () => new Date(now),
    procInspector: inspectorFor({
      processes: { 9100: runningProcess("bash /tmp/peer.sh ask recent-topic") },
    }),
  });
  const overview = await store.getOverview();

  assert.equal(overview.topics[0].status, "running");
  assert.equal(overview.concurrency.running, 1);
  assert.equal(overview.stats.running, 1);
  assert.equal(overview.stats.stalled, 0);
});

test("a boolean process-check function can be injected for tests", async (t) => {
  const { peerHome } = await fixture(t);
  const topicDir = path.join(peerHome, "topics", "mock-process-topic");
  await write(path.join(topicDir, "lock", "pid"), "9300\n");
  await write(path.join(topicDir, "lock", "info"), "agent=codex\ncwd=/work/mock\n");
  await write(path.join(topicDir, "raw", "001-codex.log"), '{"type":"turn.started"}\n');

  const store = new PeerStore({
    peerHome,
    procInspector: (pid) => pid === 9300,
  });
  const detail = await store.getTopic("mock-process-topic");

  assert.equal(detail.topic.status, "running");
  assert.equal(detail.topic.running.pid, 9300);
  assert.equal(detail.topic.metaMissing, true);
  assert.equal(detail.topic.agent, "codex");
  assert.equal(detail.topic.cwd, "/work/mock");
});

test("failed state outranks merged and missing answer is detected", async (t) => {
  const { peerHome } = await fixture(t);
  const topicDir = path.join(peerHome, "topics", "failed-merged");
  await write(path.join(topicDir, "meta"), "agent=codex\nsession=s1\ncwd=/work/f\n");
  await write(path.join(topicDir, "parent"), "main\n");
  await write(path.join(topicDir, "merged"), "2026-11-25\n");
  await write(path.join(topicDir, "raw", "001-codex.log"), '{"type":"turn.started"}\n');

  const store = new PeerStore({
    peerHome,
    procInspector: inspectorFor(),
  });
  const detail = await store.getTopic("failed-merged");

  assert.equal(detail.topic.status, "failed");
});

test("branch records produce merged/unmerged states and overview stats", async (t) => {
  const { peerHome } = await fixture(t);
  const mainDir = path.join(peerHome, "topics", "main-topic");
  const openDir = path.join(peerHome, "topics", "main-topic.b1-open");
  const doneDir = path.join(peerHome, "topics", "main-topic.b1-done");
  await write(path.join(mainDir, "meta"), "agent=codex\nsession=s0\ncwd=/work/main\n");
  await write(
    path.join(mainDir, "branches"),
    "main-topic.b1-open\nmain-topic.b1-done\n",
  );
  await write(path.join(openDir, "meta"), "agent=qoder\nsession=s1\ncwd=/work/main\n");
  await write(path.join(openDir, "parent"), "main-topic\n");
  await write(path.join(doneDir, "meta"), "agent=codex\nsession=s2\ncwd=/work/main\n");
  await write(path.join(doneDir, "parent"), "main-topic\n");
  await write(path.join(doneDir, "merged"), "2026-11-25 12:00:00 CST\n");

  const store = new PeerStore({
    peerHome,
    procInspector: inspectorFor(),
  });
  const overview = await store.getOverview();
  const byName = Object.fromEntries(overview.topics.map((topic) => [topic.name, topic]));

  assert.equal(byName["main-topic"].status, "idle");
  assert.deepEqual(byName["main-topic"].branches, [
    "main-topic.b1-open",
    "main-topic.b1-done",
  ]);
  assert.equal(byName["main-topic.b1-open"].status, "unmerged");
  assert.equal(byName["main-topic.b1-done"].status, "merged");
  assert.equal(overview.stats.unmergedBranches, 1);
});

test("transcript, plan tables, decisions, rounds, and quota counts are parsed", async (t) => {
  const { peerHome } = await fixture(t);
  const topicDir = path.join(peerHome, "topics", "detailed-topic");
  await write(
    path.join(topicDir, "meta"),
    "agent=codex\nsession=session-1\ncwd=/work/detail\n",
  );
  await write(
    path.join(topicDir, "transcript.md"),
    [
      "",
      "## 2026-11-25 10:00:00 CST · user → codex",
      "",
      "> first line",
      "> ## quoted heading stays body",
      "",
      "## 2026-11-25 10:01:00 CST · codex",
      "",
      "> answer",
      "",
    ].join("\n"),
  );
  await write(
    path.join(topicDir, "plan.md"),
    [
      "# plan",
      "",
      "| 节点 | 做什么（角色/视角） | agent | 依赖 | 读写 | 状态 |",
      "|---|---|---|---|---|---|",
      "| n1 | inspect | codex | - | r | 完成 |",
      "| n2 | build | qoder | n1 | w | 进行中 |",
      "",
      "## 决策记录",
      "- 18:30 choose qoder",
      "- 19:00 merge",
      "",
    ].join("\n"),
  );
  await write(path.join(topicDir, "raw", "001-codex.log"), '{"type":"turn.started"}\n');
  await write(path.join(topicDir, "raw", "001-codex.log.answer"), "ok\n");
  await write(path.join(topicDir, "raw", "001-codex.log.err"), "warning\n");
  await write(path.join(topicDir, "raw", "001-codex.log.quota"), "{}\n");

  const store = new PeerStore({
    peerHome,
    procInspector: inspectorFor(),
  });
  const detail = await store.getTopic("detailed-topic");

  assert.equal(detail.turns.length, 2);
  assert.equal(detail.turns[0].who, "user → codex");
  assert.match(detail.turns[0].body, /quoted heading stays body/);
  assert.equal(detail.plan.nodes.length, 2);
  assert.deepEqual(detail.plan.nodes[0], {
    node: "n1",
    task: "inspect",
    agent: "codex",
    deps: "-",
    rw: "r",
    status: "完成",
  });
  assert.deepEqual(detail.plan.decisions, [
    "18:30 choose qoder",
    "19:00 merge",
  ]);
  assert.equal(detail.rounds[0].hasAnswer, true);
  assert.equal(detail.rounds[0].hasError, true);
  assert.equal(detail.rounds[0].hasQuotaFallback, true);
  assert.equal(detail.rounds[0].quotaFile, "001-codex.log.quota");
  assert.match(detail.rounds[0].errPreview, /warning/);
  assert.equal(detail.topic.quotaFallbackCount, 1);
  assert.equal(detail.topic.status, "failed");
});

test("overview reads config, scopes, resource locks, and quota totals", async (t) => {
  const { peerHome } = await fixture(t);
  const now = Date.now();
  await write(
    path.join(peerHome, "config"),
    "codex_model=codex/x#high\ncodex_fallback_model=group/y#max\n",
  );
  await write(path.join(peerHome, "current", "default", "codex"), "topic-a\n");
  await write(path.join(peerHome, "current", "default", ".last"), "codex\n");
  await write(path.join(peerHome, "res", "deploy", "pid"), "9200\n");
  await write(path.join(peerHome, "res", "deploy", "topic"), "topic-a\n");
  const topicDir = path.join(peerHome, "topics", "topic-a");
  await write(path.join(topicDir, "meta"), "agent=codex\nsession=s\ncwd=/work/a\n");
  await write(path.join(topicDir, "raw", "001-codex.log"), "{}\n");
  await write(path.join(topicDir, "raw", "001-codex.log.answer"), "ok\n");
  await write(path.join(topicDir, "raw", "001-codex.log.quota"), "{}\n");
  await write(path.join(topicDir, "raw", "002-codex.log"), "{}\n");
  await write(path.join(topicDir, "raw", "002-codex.log.answer"), "ok\n");
  await write(path.join(topicDir, "raw", "002-codex.log.quota"), "{}\n");
  await setMtime(path.join(topicDir, "raw", "001-codex.log"), now - 1000);

  const store = new PeerStore({
    peerHome,
    now: () => new Date(now),
    maxParallel: 7,
    procInspector: inspectorFor({
      processes: {
        9200: { alive: true, stat: "S", command: "node app.mjs" },
      },
    }),
  });
  const overview = await store.getOverview();

  assert.deepEqual(overview.config, {
    codex_model: "codex/x#high",
    codex_fallback_model: "group/y#max",
  });
  assert.equal(overview.concurrency.limit, 7);
  assert.deepEqual(overview.scopes, [
    { scope: "default", lastAgent: "codex", current: { codex: "topic-a" } },
  ]);
  assert.deepEqual(overview.locks, [
    { resource: "deploy", pid: 9200, alive: true, topic: "topic-a" },
  ]);
  assert.equal(overview.stats.quotaFallbacks, 2);
  assert.deepEqual(overview.stats.byAgent, { codex: 1 });
});

test("codex NDJSON maps to session/thinking/tool/result/text/usage events", () => {
  const file = "001-codex.log";
  const text = [
    '{"type":"thread.started","thread_id":"thread-1"}',
    '{"type":"turn.started"}',
    '{"type":"item.completed","item":{"id":"r","type":"reasoning","text":"think"}}',
    '{"type":"item.started","item":{"id":"c","type":"command_execution","command":"echo hi"}}',
    '{"type":"item.completed","item":{"id":"c","type":"command_execution","command":"echo hi","aggregated_output":"hi\\n","exit_code":0,"status":"completed"}}',
    '{"type":"item.completed","item":{"id":"m","type":"agent_message","text":"answer"}}',
    '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}',
  ].join("\n");

  assert.equal(detectAgent(file), "codex");
  const events = parseLogText(`${text}\n`, { agent: "codex" });
  assert.deepEqual(
    events.map((item) => item.kind),
    [
      "session",
      "status",
      "thinking",
      "tool_use",
      "tool_result",
      "text",
      "usage",
    ],
  );
  assert.match(events[0].detail, /thread-1/);
  assert.match(events[4].detail, /exit=0/);
  assert.match(events.at(-1).detail, /input=10/);
});

test("qoder plain text is parsed as text and recognizable errors", () => {
  const events = parseLogText(
    "Linus, task complete\nQoder CLI temporarily could not read your saved login (EPERM).\n",
    { agent: "qoder" },
  );
  assert.deepEqual(events.map((item) => item.kind), ["text", "error"]);
  assert.equal(events[0].seq, 1);
  assert.equal(events[1].seq, 2);
});

test("incremental parser buffers half lines and incomplete UTF-8 bytes", () => {
  const line = '{"type":"item.completed","item":{"id":"m","type":"agent_message","text":"你好"}}\n';
  const bytes = Buffer.from(line);
  const split = bytes.length - 8;
  const parser = new IncrementalLogParser({ agent: "codex", file: "001-codex.log" });

  const first = parser.push(bytes.subarray(0, split));
  assert.equal(first.events.length, 0);
  assert.equal(first.rawChunk, "");
  assert.equal(first.nextOffset, 0);

  const second = parser.push(bytes.subarray(split));
  assert.equal(second.events.length, 1);
  assert.equal(second.events[0].kind, "text");
  assert.match(second.events[0].detail, /你好/);
  assert.equal(second.nextOffset, bytes.length);
  assert.match(second.rawChunk, /你好/);
});

test("opencode and dst/pi fixtures map their native event shapes", () => {
  const opencode = parseLogText(
    [
      '{"type":"text","sessionID":"s","part":{"type":"text","text":"hello"}}',
      '{"type":"tool_use","sessionID":"s","part":{"type":"tool","tool":"shell","state":{"status":"completed","input":{"command":"pwd"},"output":"/tmp"}}}',
      '{"type":"step_finish","sessionID":"s","part":{"tokens":{"input":3,"output":4}}}',
    ].join("\n"),
    { agent: "opencode" },
  );
  assert.deepEqual(
    opencode.map((item) => item.kind),
    ["text", "tool_use", "tool_result", "usage"],
  );

  const dst = parseLogText(
    [
      '{"type":"text","text":"chunk"}',
      '{"type":"final","text":"done","sessionId":"s"}',
    ].join("\n"),
    { agent: "dst" },
  );
  assert.deepEqual(dst.map((item) => item.kind), ["text", "text"]);

  const pi = parseLogText(
    [
      '{"type":"session","id":"s"}',
      '{"type":"tool_execution_start","toolName":"bash","args":{"cmd":"pwd"}}',
      '{"type":"tool_execution_end","toolName":"bash","result":"/tmp","isError":false}',
      '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}',
    ].join("\n"),
    { agent: "pi" },
  );
  assert.deepEqual(
    pi.map((item) => item.kind),
    ["session", "tool_use", "tool_result", "text"],
  );
});

test("raw endpoint reports complete-line cursor, total bytes, limit, and raw tail", async (t) => {
  const { peerHome } = await fixture(t);
  const topicDir = path.join(peerHome, "topics", "raw-topic");
  await write(path.join(topicDir, "meta"), "agent=codex\nsession=s\ncwd=/work/raw\n");
  const complete = [
    '{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"one"}}',
    '{"type":"item.completed","item":{"id":"m2","type":"agent_message","text":"two"}}',
    '{"type":"item.completed","item":{"id":"m3","type":"agent_message","text":"partial"}}',
  ].join("\n");
  await write(path.join(topicDir, "raw", "001-codex.log"), `${complete}\n{"type":"turn.started"}`);
  await write(path.join(topicDir, "raw", "001-codex.log.answer"), "ok\n");

  const store = new PeerStore({
    peerHome,
    procInspector: inspectorFor(),
  });
  const parsed = await store.getRaw("raw-topic", "001-codex.log", {
    mode: "parsed",
    limit: 2,
  });
  const raw = await store.getRaw("raw-topic", "001-codex.log", {
    mode: "raw",
    limit: 1,
  });

  assert.equal(parsed.events.length, 2);
  assert.equal(parsed.events[0].kind, "text");
  assert.equal(parsed.truncated, true);
  assert.ok(parsed.offset < parsed.bytes);
  assert.equal(parsed.offset, Buffer.byteLength(`${complete}\n`));
  assert.equal(raw.events.length, 0);
  assert.match(raw.rawTail, /partial/);
});

test("state.json and worktree files populate topic summary fields", async (t) => {
  const { peerHome } = await fixture(t);
  await write(
    path.join(peerHome, "topics", "main-topic", "state.json"),
    JSON.stringify({
      project: "/work/repo",
      status: "needs_you",
      goal: "ship board",
      summary: "waiting on review",
      worktree: "/state/wt",
      branch: "state-branch",
    }),
  );
  await write(
    path.join(peerHome, "topics", "main-topic", "worktree"),
    "path=/wt/main-topic\nbranch=wt-branch\nrepo=/work/repo\n",
  );
  await write(
    path.join(peerHome, "topics", "state-only", "state.json"),
    JSON.stringify({
      project: "/work/repo2",
      status: "working",
      goal: "fallback goal",
      summary: "still running",
      worktree: "/state/only-wt",
      branch: "state-only-branch",
    }),
  );
  await write(path.join(peerHome, "topics", "state-only", "meta"), "agent=codex\n");

  const store = new PeerStore({ peerHome, procInspector: inspectorFor() });
  const main = await store.getTopic("main-topic");
  const stateOnly = await store.getTopic("state-only");

  assert.equal(main.topic.project, "/work/repo");
  assert.equal(main.topic.peerState, "needs_you");
  assert.equal(main.topic.goal, "ship board");
  assert.equal(main.topic.summary, "waiting on review");
  assert.equal(main.topic.worktreePath, "/wt/main-topic");
  assert.equal(main.topic.worktreeBranch, "wt-branch");
  assert.equal(stateOnly.topic.peerState, null);
  assert.equal(stateOnly.topic.worktreePath, "/state/only-wt");
  assert.equal(stateOnly.topic.worktreeBranch, "state-only-branch");

  const overview = await store.getOverview();
  const listed = overview.topics.find((item) => item.name === "main-topic");
  assert.equal(listed.project, "/work/repo");
  assert.equal(listed.peerState, "needs_you");
  assert.equal(listed.goal, "ship board");
  assert.equal(listed.summary, "waiting on review");
  assert.equal(listed.worktreePath, "/wt/main-topic");
  assert.equal(listed.worktreeBranch, "wt-branch");
});

test("corrupt state.json and cleaned worktree degrade to null", async (t) => {
  const { peerHome } = await fixture(t);
  const corruptDir = path.join(peerHome, "topics", "corrupt-state");
  await write(path.join(corruptDir, "state.json"), "{not-json");
  await write(path.join(corruptDir, "worktree"), "path=/wt/corrupt\nbranch=corrupt-branch\n");
  const cleanedDir = path.join(peerHome, "topics", "cleaned-wt");
  await write(
    path.join(cleanedDir, "state.json"),
    JSON.stringify({
      project: "/work/repo",
      status: "merged",
      goal: "landed",
      summary: "done",
      worktree: "/state/stale-wt",
      branch: "stale-branch",
    }),
  );
  await write(
    path.join(cleanedDir, "worktree"),
    "path=/wt/cleaned\nbranch=cleaned-branch\ncleaned=2026-12-21 19:00:00 CST\n",
  );
  const emptyDir = path.join(peerHome, "topics", "no-extras");
  await write(path.join(emptyDir, "meta"), "agent=codex\n");

  const store = new PeerStore({ peerHome, procInspector: inspectorFor() });
  const corrupt = await store.getTopic("corrupt-state");
  const cleaned = await store.getTopic("cleaned-wt");
  const empty = await store.getTopic("no-extras");

  for (const field of ["project", "peerState", "goal", "summary"]) {
    assert.equal(corrupt.topic[field], null);
  }
  assert.equal(corrupt.topic.worktreePath, "/wt/corrupt");
  assert.equal(corrupt.topic.worktreeBranch, "corrupt-branch");

  assert.equal(cleaned.topic.project, "/work/repo");
  assert.equal(cleaned.topic.peerState, "merged");
  assert.equal(cleaned.topic.worktreePath, null);
  assert.equal(cleaned.topic.worktreeBranch, null);

  for (const field of [
    "project",
    "worktreeBranch",
    "worktreePath",
    "peerState",
    "goal",
    "summary",
  ]) {
    assert.equal(empty.topic[field], null);
  }
});

test("parseUsageJsonl sums turns, skips corrupt lines, and returns null when empty", () => {
  const text = [
    JSON.stringify({
      turn: 1,
      time: "2026-12-22T10:00:00Z",
      agent: "claude",
      model: "opus",
      input_tokens: 100,
      output_tokens: 20,
      cache_read_tokens: 300,
      cache_write_tokens: 40,
      cost_usd: 0.01,
      duration_ms: 1000,
    }),
    "{not json",
    "",
    JSON.stringify({ nope: true }),
    JSON.stringify({
      turn: 2,
      time: "2026-12-22T10:01:00Z",
      agent: "claude",
      input_tokens: 50,
      output_tokens: 10,
      cache_read_tokens: 100,
      cost_usd: 0.02,
      duration_ms: 500,
    }),
  ].join("\n");

  assert.deepEqual(parseUsageJsonl(text), {
    turns: 3,
    inputTokens: 150,
    outputTokens: 30,
    cacheReadTokens: 400,
    cacheWriteTokens: 40,
    totalTokens: 180,
    costUsd: 0.03,
    durationMs: 1500,
  });
  assert.equal(parseUsageJsonl(""), null);
  assert.equal(parseUsageJsonl("{broken\n\n"), null);
  assert.equal(parseUsageJsonl(null), null);
});

test("topic usage comes from usage.jsonl, falls back to state.json.usage, else null", async (t) => {
  const { peerHome } = await fixture(t);
  const jsonlDir = path.join(peerHome, "topics", "with-usage");
  await write(path.join(jsonlDir, "meta"), "agent=claude\n");
  await write(
    path.join(jsonlDir, "usage.jsonl"),
    [
      JSON.stringify({
        turn: 1,
        input_tokens: 1000,
        output_tokens: 200,
        cache_read_tokens: 500,
        cache_write_tokens: 50,
        cost_usd: 0.0125,
        duration_ms: 1200,
      }),
      JSON.stringify({
        turn: 2,
        input_tokens: 100,
        output_tokens: 30,
        cost_usd: 0.0025,
        duration_ms: 300,
      }),
    ].join("\n"),
  );
  // state.json fallback must lose to usage.jsonl when both exist.
  await write(
    path.join(jsonlDir, "state.json"),
    JSON.stringify({
      usage: { turns: 9, input_tokens: 9999, output_tokens: 999 },
    }),
  );

  const stateDir = path.join(peerHome, "topics", "state-usage");
  await write(path.join(stateDir, "meta"), "agent=codex\n");
  await write(
    path.join(stateDir, "state.json"),
    JSON.stringify({
      project: "/work/repo",
      usage: {
        turns: 4,
        input_tokens: 4000,
        output_tokens: 800,
        cache_read_tokens: 1000,
        cache_write_tokens: 200,
        cost_usd: 0.25,
        duration_ms: 9000,
      },
    }),
  );

  const bareDir = path.join(peerHome, "topics", "no-usage");
  await write(path.join(bareDir, "meta"), "agent=qoder\n");
  await write(path.join(bareDir, "state.json"), JSON.stringify({ usage: { turns: 0 } }));

  const store = new PeerStore({ peerHome, procInspector: inspectorFor() });
  const jsonl = await store.getTopic("with-usage");
  const state = await store.getTopic("state-usage");
  const bare = await store.getTopic("no-usage");

  assert.deepEqual(jsonl.topic.usage, {
    turns: 2,
    inputTokens: 1100,
    outputTokens: 230,
    cacheReadTokens: 500,
    cacheWriteTokens: 50,
    totalTokens: 1330,
    costUsd: 0.015,
    durationMs: 1500,
  });
  assert.deepEqual(state.topic.usage, {
    turns: 4,
    inputTokens: 4000,
    outputTokens: 800,
    cacheReadTokens: 1000,
    cacheWriteTokens: 200,
    totalTokens: 4800,
    costUsd: 0.25,
    durationMs: 9000,
  });
  assert.equal(bare.topic.usage, null);
});

test("getOverview aggregates usage across visible topics", async (t) => {
  const { peerHome } = await fixture(t);
  const firstDir = path.join(peerHome, "topics", "topic-a");
  const secondDir = path.join(peerHome, "topics", "topic-b");
  await write(path.join(firstDir, "meta"), "agent=claude\n");
  await write(
    path.join(firstDir, "usage.jsonl"),
    JSON.stringify({
      turn: 1,
      input_tokens: 100,
      output_tokens: 20,
      cache_read_tokens: 10,
      cache_write_tokens: 5,
      cost_usd: 0.1,
      duration_ms: 100,
    }),
  );
  await write(path.join(secondDir, "meta"), "agent=codex\n");
  await write(
    path.join(secondDir, "state.json"),
    JSON.stringify({
      usage: {
        turns: 2,
        input_tokens: 200,
        output_tokens: 40,
        cache_read_tokens: 20,
        cache_write_tokens: 10,
        cost_usd: 0.2,
        duration_ms: 200,
      },
    }),
  );

  const store = new PeerStore({ peerHome, procInspector: inspectorFor() });
  const overview = await store.getOverview();
  const byName = Object.fromEntries(overview.topics.map((topic) => [topic.name, topic]));

  assert.equal(byName["topic-a"].usage.totalTokens, 120);
  assert.equal(byName["topic-b"].usage.totalTokens, 240);
  assert.deepEqual(overview.stats.usage, {
    turns: 3,
    inputTokens: 300,
    outputTokens: 60,
    cacheReadTokens: 30,
    cacheWriteTokens: 15,
    totalTokens: 360,
    costUsd: 0.3,
    durationMs: 300,
  });

  const emptyStore = new PeerStore({
    peerHome: path.join(peerHome, "empty-home"),
    procInspector: inspectorFor(),
  });
  const emptyOverview = await emptyStore.getOverview();
  assert.equal(emptyOverview.stats.usage, null);
});

test("boardEntries parses own board.jsonl, skips bad lines, and sorts by seq", async (t) => {
  const { peerHome } = await fixture(t);
  const topicDir = path.join(peerHome, "topics", "board-main");
  await write(path.join(topicDir, "meta"), "agent=codex\n");
  await write(
    path.join(topicDir, "board.jsonl"),
    [
      JSON.stringify({
        seq: 3,
        time: "2026-12-21T19:03:00+08:00",
        from: "claude",
        topic: "board-main",
        kind: "post",
        text: "third",
      }),
      "{broken json",
      "",
      JSON.stringify({
        seq: 1,
        time: "2026-12-21T19:01:00+08:00",
        from: "codex",
        topic: "b1",
        kind: "fork",
        text: "first",
      }),
      "null",
      JSON.stringify({
        seq: 2,
        time: "2026-12-21T19:02:00+08:00",
        from: "codex",
        topic: "b1",
        kind: "done",
        text: "second",
      }),
    ].join("\n"),
  );
  await write(path.join(peerHome, "topics", "no-board", "meta"), "agent=codex\n");

  const store = new PeerStore({ peerHome, procInspector: inspectorFor() });
  const main = await store.getTopic("board-main");
  const missing = await store.getTopic("no-board");

  assert.deepEqual(main.boardEntries, [
    {
      seq: 1,
      time: "2026-12-21T19:01:00+08:00",
      from: "codex",
      topic: "b1",
      kind: "fork",
      text: "first",
    },
    {
      seq: 2,
      time: "2026-12-21T19:02:00+08:00",
      from: "codex",
      topic: "b1",
      kind: "done",
      text: "second",
    },
    {
      seq: 3,
      time: "2026-12-21T19:03:00+08:00",
      from: "claude",
      topic: "board-main",
      kind: "post",
      text: "third",
    },
  ]);
  assert.deepEqual(missing.boardEntries, []);
});

test("branch topic reads boardEntries from its parent topic", async (t) => {
  const { peerHome } = await fixture(t);
  const parentDir = path.join(peerHome, "topics", "root-topic");
  const branchDir = path.join(peerHome, "topics", "branch-topic");
  await write(path.join(parentDir, "meta"), "agent=claude\n");
  await write(
    path.join(parentDir, "board.jsonl"),
    `${JSON.stringify({
      seq: 1,
      time: "t1",
      from: "claude",
      topic: "root-topic",
      kind: "fork",
      text: "parent entry",
    })}\n`,
  );
  await write(path.join(branchDir, "meta"), "agent=codex\n");
  await write(path.join(branchDir, "parent"), "root-topic\n");
  await write(
    path.join(branchDir, "board.jsonl"),
    `${JSON.stringify({
      seq: 99,
      time: "t9",
      from: "decoy",
      topic: "branch-topic",
      kind: "post",
      text: "should be ignored",
    })}\n`,
  );

  const store = new PeerStore({ peerHome, procInspector: inspectorFor() });
  const branch = await store.getTopic("branch-topic");

  assert.equal(branch.topic.parent, "root-topic");
  assert.deepEqual(branch.boardEntries, [
    {
      seq: 1,
      time: "t1",
      from: "claude",
      topic: "root-topic",
      kind: "fork",
      text: "parent entry",
    },
  ]);
});

test("boardEntries parses reply_to/task_id and boardTasks reads tasks.json from parent topic", async (t) => {
  const { peerHome } = await fixture(t);
  const rootDir = path.join(peerHome, "topics", "discuss-root");
  const childDir = path.join(peerHome, "topics", "discuss-root.b1-p01");
  await write(path.join(rootDir, "meta"), "agent=claude\n");
  await write(
    path.join(rootDir, "board.jsonl"),
    `${JSON.stringify({
      seq: 2,
      time: "t2",
      from: "discuss-root.b1-p01",
      topic: "discuss-root.b1-p01",
      kind: "lemma",
      reply_to: 1,
      task_id: 3,
      full_len: 4096,
      text: "proved lemma",
    })}\n`,
  );
  await write(
    path.join(rootDir, "tasks.json"),
    JSON.stringify({
      topic: "discuss-root",
      tasks: [
        {
          id: 3,
          parent_id: 1,
          title: "Case m < -0.9",
          body: "check cap",
          status: "proved",
          owner: "discuss-root.b1-p01",
          result: "verified",
          created_at: "t1",
          updated_at: "t2",
        },
      ],
    }),
  );
  await write(path.join(childDir, "meta"), "agent=claude\n");
  await write(path.join(childDir, "parent"), "discuss-root\n");

  const store = new PeerStore({ peerHome, procInspector: inspectorFor() });
  const detail = await store.getTopic("discuss-root.b1-p01");

  assert.deepEqual(detail.boardEntries, [
    {
      seq: 2,
      time: "t2",
      from: "discuss-root.b1-p01",
      topic: "discuss-root.b1-p01",
      kind: "lemma",
      replyTo: 1,
      taskId: 3,
      fullLen: 4096,
      text: "proved lemma",
    },
  ]);
  assert.equal(detail.boardTasks.length, 1);
  assert.equal(detail.boardTasks[0].id, 3);
  assert.equal(detail.boardTasks[0].parentId, 1);
  assert.equal(detail.boardTasks[0].status, "proved");
});

test("standalone transcript and plan parsers tolerate missing input", () => {
  assert.deepEqual(parseTranscript(""), []);
  assert.deepEqual(parsePlanMarkdown(null), {
    raw: null,
    nodes: [],
    decisions: [],
  });
});

test("isPeerScriptCommand recognizes both legacy peer.sh and Go peer-bin", () => {
  assert.equal(isPeerScriptCommand("/Users/expo/.local/bin/peer-bin ask t1"), true);
  assert.equal(isPeerScriptCommand("peer-bin discuss claude -n 3"), true);
  assert.equal(isPeerScriptCommand("/path/to/scripts/peer.sh say claude"), true);
  assert.equal(isPeerScriptCommand("bash /path/to/scripts/peer.sh ask t1"), true);
  assert.equal(isPeerScriptCommand("node /tmp/peer-bin.js"), false);
  assert.equal(isPeerScriptCommand("python3 script.py"), false);
});

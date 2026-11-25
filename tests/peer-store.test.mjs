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
  parsePlanMarkdown,
  parseTranscript,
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

test("standalone transcript and plan parsers tolerate missing input", () => {
  assert.deepEqual(parseTranscript(""), []);
  assert.deepEqual(parsePlanMarkdown(null), {
    raw: null,
    nodes: [],
    decisions: [],
  });
});

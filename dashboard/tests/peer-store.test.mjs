import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";

import {
  IncrementalLogParser,
  detectAgent,
  parseLogText,
} from "../src/log-parser.mjs";
import { readLogInitModel } from "../src/topic-collector.mjs";
import { parseUsageEntries, readBoardSummaryFast } from "../src/board-reader.mjs";
import {
  PeerStore,
  STALLED_THRESHOLD_SEC,
  isPeerScriptCommand,
  parsePlanMarkdown,
  parseTimestampMs,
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

async function writeBoardDb(filePath, { posts = [], tasks = [] } = {}) {
  const { DatabaseSync } = await import("node:sqlite");
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const db = new DatabaseSync(filePath);
  try {
    db.exec(`
      CREATE TABLE posts (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        time TEXT NOT NULL,
        author TEXT NOT NULL,
        topic TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'post',
        reply_to INTEGER,
        task_id INTEGER,
        body TEXT NOT NULL
      );
      CREATE TABLE tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        parent_id INTEGER,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open',
        owner TEXT NOT NULL DEFAULT '',
        result TEXT NOT NULL DEFAULT '',
        verify_cmd TEXT NOT NULL DEFAULT '',
        verify_cwd TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    const insertPost = db.prepare(
      "INSERT INTO posts (seq, time, author, topic, kind, reply_to, task_id, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const post of posts) {
      insertPost.run(
        post.seq ?? null,
        post.time,
        post.author,
        post.topic,
        post.kind ?? "post",
        post.reply_to ?? null,
        post.task_id ?? null,
        post.body,
      );
    }
    const insertTask = db.prepare(
      "INSERT INTO tasks (id, parent_id, title, body, status, owner, result, verify_cmd, verify_cwd, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const task of tasks) {
      insertTask.run(
        task.id ?? null,
        task.parent_id ?? null,
        task.title,
        task.body ?? "",
        task.status ?? "open",
        task.owner ?? "",
        task.result ?? "",
        task.verify_cmd ?? "",
        task.verify_cwd ?? "",
        task.created_at ?? "t1",
        task.updated_at ?? "t2",
      );
    }
  } finally {
    db.close();
  }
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

test("merged and closed outrank historical errors; failureReason classifies timeout/interrupted/quota/error accurately", async (t) => {
  const { peerHome } = await fixture(t);

  // 1. Merged branch with historical missing answer / .err is resolved -> merged (NOT failed!)
  const mergedDir = path.join(peerHome, "topics", "resolved-merged");
  await write(path.join(mergedDir, "meta"), "agent=codex\nsession=s1\ncwd=/work/f\n");
  await write(path.join(mergedDir, "parent"), "main\n");
  await write(path.join(mergedDir, "merged"), "2026-11-25\n");
  await write(path.join(mergedDir, "raw", "001-codex.log"), '{"type":"turn.started"}\n');
  await write(path.join(mergedDir, "raw", "001-codex.log.err"), "peer: claude 退出码 124\n");

  // 2. Closed topic with historical error -> idle (NOT failed!)
  const closedDir = path.join(peerHome, "topics", "resolved-closed");
  await write(path.join(closedDir, "meta"), "agent=claude\nsession=s2\ncwd=/work/f\n");
  await write(path.join(closedDir, "state.json"), JSON.stringify({ status: "closed", last_rc: 0 }));
  await write(path.join(closedDir, "raw", "001-claude.log"), '{"type":"system"}\n');
  await write(path.join(closedDir, "raw", "001-claude.log.err"), "warning\n");

  // 3. Round with state.last_rc === 0 and non-empty .answer succeeds even if stderr wrote warnings
  const warnOkDir = path.join(peerHome, "topics", "warn-ok");
  await write(path.join(warnOkDir, "meta"), "agent=claude\nsession=s3\ncwd=/work/f\n");
  await write(path.join(warnOkDir, "state.json"), JSON.stringify({ status: "waiting", last_rc: 0 }));
  await write(path.join(warnOkDir, "raw", "001-claude.log"), '{"type":"result"}\n');
  await write(path.join(warnOkDir, "raw", "001-claude.log.answer"), "all good\n");
  await write(path.join(warnOkDir, "raw", "001-claude.log.err"), "[claude-code:unrecognized_model]\n");

  // 4. Timeout (last_rc=5 / exit 124) -> failureReason === "timeout"
  const timeoutDir = path.join(peerHome, "topics", "timed-out");
  await write(path.join(timeoutDir, "meta"), "agent=claude\nsession=s4\ncwd=/work/f\n");
  await write(path.join(timeoutDir, "state.json"), JSON.stringify({ status: "needs_you", last_rc: 5 }));
  await write(path.join(timeoutDir, "raw", "001-claude.log"), '{"type":"system"}\n');
  await write(path.join(timeoutDir, "raw", "001-claude.log.err"), "peer: claude 退出码 124\n");

  // 5. Missing answer with no error -> failureReason === "interrupted"
  const interruptedDir = path.join(peerHome, "topics", "interrupted-stop");
  await write(path.join(interruptedDir, "meta"), "agent=codex\nsession=s5\ncwd=/work/f\n");
  await write(path.join(interruptedDir, "raw", "001-codex.log"), '{"type":"turn.started"}\n');

  // 6. Genuine error (last_rc=2 + .err) -> failureReason === "error"
  const realErrDir = path.join(peerHome, "topics", "real-error");
  await write(path.join(realErrDir, "meta"), "agent=claude\nsession=s6\ncwd=/work/f\n");
  await write(path.join(realErrDir, "state.json"), JSON.stringify({ status: "needs_you", last_rc: 2 }));
  await write(path.join(realErrDir, "raw", "001-claude.log"), '{"type":"system"}\n');
  await write(path.join(realErrDir, "raw", "001-claude.log.err"), "fatal crash\n");

  const store = new PeerStore({
    peerHome,
    procInspector: inspectorFor(),
  });
  const [merged, closed, warnOk, timedOut, interrupted, realErr] = await Promise.all([
    store.getTopic("resolved-merged"),
    store.getTopic("resolved-closed"),
    store.getTopic("warn-ok"),
    store.getTopic("timed-out"),
    store.getTopic("interrupted-stop"),
    store.getTopic("real-error"),
  ]);

  assert.equal(merged.topic.status, "merged");
  assert.equal(merged.topic.failureReason, null);
  assert.equal(closed.topic.status, "idle");
  assert.equal(closed.topic.failureReason, null);
  assert.equal(warnOk.topic.status, "idle");
  assert.equal(warnOk.topic.failureReason, null);
  assert.equal(timedOut.topic.status, "failed");
  assert.equal(timedOut.topic.failureReason, "timeout");
  assert.equal(interrupted.topic.status, "failed");
  assert.equal(interrupted.topic.failureReason, "interrupted");
  assert.equal(realErr.topic.status, "failed");
  assert.equal(realErr.topic.failureReason, "error");
});

test("branch records produce merged/unmerged states and overview stats", async (t) => {
  const { peerHome } = await fixture(t);
  const mainDir = path.join(peerHome, "topics", "main-topic");
  const openDir = path.join(peerHome, "topics", "main-topic.b1-open");
  const readonlyDir = path.join(peerHome, "topics", "main-topic.b2-readonly");
  const doneDir = path.join(peerHome, "topics", "main-topic.b3-done");
  await write(path.join(mainDir, "meta"), "agent=codex\nsession=s0\ncwd=/work/main\n");
  await write(
    path.join(mainDir, "branches"),
    "main-topic.b1-open\nmain-topic.b2-readonly\nmain-topic.b3-done\n",
  );
  await write(path.join(openDir, "meta"), "agent=qoder\nsession=s1\ncwd=/work/main\n");
  await write(path.join(openDir, "parent"), "main-topic\n");
  await write(
    path.join(openDir, "worktree"),
    "path=/tmp/wt/b1-open\nbranch=peer/main-topic.b1-open\n",
  );
  await write(path.join(readonlyDir, "meta"), "agent=claude\nsession=s2\ncwd=/work/main\n");
  await write(path.join(readonlyDir, "parent"), "main-topic\n");
  await write(path.join(doneDir, "meta"), "agent=codex\nsession=s3\ncwd=/work/main\n");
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
    "main-topic.b2-readonly",
    "main-topic.b3-done",
  ]);
  assert.equal(byName["main-topic.b1-open"].status, "unmerged");
  assert.equal(byName["main-topic.b1-open"].worktreeState, "unknown");
  assert.equal(byName["main-topic.b2-readonly"].status, "idle");
  assert.equal(byName["main-topic.b3-done"].status, "merged");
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
    "default_agent=agy\nagy_model=gemini-4-neon-high\nclaude_model=claude/sonnet\ncodex_model=codex/x#high\ncodex_fallback_model=group/y#max\n",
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
    default_agent: "agy",
    agy_model: "gemini-4-neon-high",
    claude_model: "claude/sonnet",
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

test("overview.scopes includes .topics list when present for host-level grouping", async (t) => {
  const { peerHome } = await fixture(t);
  await write(
    path.join(peerHome, "current", "agy-10de8786", ".topics"),
    "claude-20261224-171258\nclaude-20261224-171259\n",
  );
  await write(
    path.join(peerHome, "current", "agy-10de8786", "claude"),
    "claude-20261224-171259\n",
  );
  const store = new PeerStore({ peerHome, procInspector: inspectorFor() });
  const overview = await store.getOverview();
  assert.deepEqual(overview.scopes, [
    {
      scope: "agy-10de8786",
      lastAgent: null,
      current: { claude: "claude-20261224-171259" },
      topics: ["claude-20261224-171258", "claude-20261224-171259"],
    },
  ]);
});

test("boardTasks exposes DAG dependsOn and nested depth-2 branch resolves top root board", async (t) => {
  const { peerHome } = await fixture(t);
  await write(path.join(peerHome, "topics", "arch", "meta"), "agent=claude\nsession=s0\ncwd=/tmp/r\n");
  await write(path.join(peerHome, "topics", "arch", "branches"), "arch.b1-lead\n");
  await write(
    path.join(peerHome, "topics", "arch", "tasks.json"),
    JSON.stringify({
      topic: "arch",
      tasks: [
        { id: 1, title: "Spec", status: "proved" },
        { id: 2, title: "Backend", status: "open", depends_on: [1] },
        { id: 3, title: "Integration", status: "open", depends_on: [1, 2] },
      ],
    }),
  );
  await write(path.join(peerHome, "topics", "arch.b1-lead", "meta"), "agent=claude\nsession=s1\ncwd=/tmp/r\n");
  await write(path.join(peerHome, "topics", "arch.b1-lead", "parent"), "arch\n");
  await write(path.join(peerHome, "topics", "arch.b1-lead", "branches"), "arch.b1-lead.b1-sub\n");
  await write(path.join(peerHome, "topics", "arch.b1-lead.b1-sub", "meta"), "agent=claude\nsession=s2\ncwd=/tmp/r\n");
  await write(path.join(peerHome, "topics", "arch.b1-lead.b1-sub", "parent"), "arch.b1-lead\n");

  const store = new PeerStore({ peerHome, procInspector: inspectorFor() });
  const subDetail = await store.getTopic("arch.b1-lead.b1-sub");
  assert.equal(subDetail.boardTasks.length, 3);
  assert.deepEqual(subDetail.boardTasks[1].dependsOn, [1]);
  assert.deepEqual(subDetail.boardTasks[2].dependsOn, [1, 2]);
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

test("parseUsageEntries maps usage.jsonl records with timeline timestamps", () => {
  const text = [
    JSON.stringify({
      turn: 1,
      time: "2026-12-22T10:00:05+08:00",
      agent: "claude",
      model: "opus",
      input_tokens: 100,
      output_tokens: 20,
      cache_read_tokens: 30,
      cache_write_tokens: 4,
      cost_usd: 0.0123456,
      duration_ms: 5000,
    }),
    "{broken",
    "",
    JSON.stringify({ time: "not-a-time", input_tokens: 5 }),
    JSON.stringify({
      turn: 2,
      time: "2026-12-22T02:01:00Z",
      agent: "codex",
      input_tokens: 10,
      output_tokens: 2,
      duration_ms: 300,
    }),
  ].join("\n");

  const entries = parseUsageEntries(text);
  assert.equal(entries.length, 3);
  assert.deepEqual(entries[0], {
    turn: 1,
    time: "2026-12-22T10:00:05+08:00",
    timeMs: Date.parse("2026-12-22T10:00:05+08:00"),
    agent: "claude",
    model: "opus",
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 30,
    cacheWriteTokens: 4,
    totalTokens: 120,
    costUsd: 0.012346,
    durationMs: 5000,
  });
  assert.equal(entries[1].turn, 2);
  assert.equal(entries[1].timeMs, null);
  assert.equal(entries[1].agent, null);
  assert.equal(entries[1].model, null);
  assert.equal(entries[1].inputTokens, 5);
  assert.equal(entries[1].outputTokens, 0);
  assert.equal(entries[2].turn, 2);
  assert.equal(entries[2].model, null);
  assert.equal(entries[2].totalTokens, 12);
  assert.equal(entries[2].timeMs, Date.parse("2026-12-22T02:01:00Z"));
  assert.deepEqual(parseUsageEntries(""), []);
  assert.deepEqual(parseUsageEntries(null), []);
});

test("parseTimestampMs treats Go CST timestamps as +08:00", () => {
  assert.equal(
    parseTimestampMs("2026-11-25 10:00:00 CST"),
    Date.UTC(2026, 10, 25, 2, 0, 0),
  );
  assert.equal(
    parseTimestampMs("2026-11-25T02:00:00Z"),
    Date.UTC(2026, 10, 25, 2, 0, 0),
  );
  assert.equal(
    parseTimestampMs("2026-11-25T10:00:00+08:00"),
    Date.UTC(2026, 10, 25, 2, 0, 0),
  );
  assert.equal(parseTimestampMs("not a time"), null);
  assert.equal(parseTimestampMs(""), null);
});

test("getTopic reads full posts and task tree from SQLite board.db", async (t) => {
  const { peerHome } = await fixture(t);
  const rootDir = path.join(peerHome, "topics", "sqlite-root");
  const branchDir = path.join(peerHome, "topics", "sqlite-root.b1-long");
  const longText = `line1\n${"x".repeat(1500)}\n\nQED_END_MARKER`;
  await write(path.join(rootDir, "meta"), "agent=claude\n");
  // Stale JSONL mirror must lose to board.db.
  await write(
    path.join(rootDir, "board.jsonl"),
    `${JSON.stringify({ seq: 1, time: "t-old", from: "agy", topic: "sqlite-root", kind: "post", text: "stale mirror" })}\n`,
  );
  await writeBoardDb(path.join(rootDir, "board.db"), {
    posts: [
      {
        seq: 1,
        time: "2026-12-22T10:00:00+08:00",
        author: "agy",
        topic: "sqlite-root",
        kind: "fork",
        body: "fork task",
      },
      {
        seq: 2,
        time: "2026-12-22T10:01:00+08:00",
        author: "sqlite-root.b1-long",
        topic: "sqlite-root.b1-long",
        kind: "proof",
        reply_to: 1,
        task_id: 7,
        body: longText,
      },
    ],
    tasks: [
      {
        id: 5,
        parent_id: null,
        title: "root task",
        body: "root body",
        status: "split",
        owner: "sqlite-root",
        result: "",
        verify_cmd: "",
        verify_cwd: "",
        created_at: "c1",
        updated_at: "u1",
      },
      {
        id: 7,
        parent_id: 5,
        title: "prove cap",
        body: "full proof body",
        status: "proved",
        owner: "sqlite-root.b1-long",
        result: "verified",
        verify_cmd: "npm run test:node",
        verify_cwd: "/work/repo",
        created_at: "c2",
        updated_at: "u2",
      },
    ],
  });
  await write(path.join(branchDir, "meta"), "agent=claude\n");
  await write(path.join(branchDir, "parent"), "sqlite-root\n");

  const store = new PeerStore({ peerHome, procInspector: inspectorFor() });
  const detail = await store.getTopic("sqlite-root.b1-long");

  assert.equal(detail.boardEntries.length, 2);
  assert.equal(detail.boardEntries[0].text, "fork task");
  assert.equal(detail.boardEntries[1].text, longText);
  assert.match(detail.boardEntries[1].text, /QED_END_MARKER/);
  assert.equal(detail.boardEntries[1].fullLen, longText.length);
  assert.equal(detail.boardEntries[1].replyTo, 1);
  assert.equal(detail.boardEntries[1].taskId, 7);
  assert.equal(detail.boardEntries[1].from, "sqlite-root.b1-long");
  assert.equal(detail.boardTasks.length, 2);
  assert.deepEqual(detail.boardTasks[0], {
    id: 5,
    parentId: null,
    title: "root task",
    body: "root body",
    status: "split",
    owner: "sqlite-root",
    result: "",
    verifyCmd: "",
    verifyCwd: "",
    createdAt: "c1",
    updatedAt: "u1",
  });
  assert.equal(detail.boardTasks[1].parentId, 5);
  assert.equal(detail.boardTasks[1].status, "proved");
  assert.equal(detail.boardTasks[1].verifyCmd, "npm run test:node");
  assert.equal(detail.boardTasks[1].verifyCwd, "/work/repo");
});

test("getTopic falls back to board.jsonl and tasks.json when board.db is corrupt", async (t) => {
  const { peerHome } = await fixture(t);
  const dir = path.join(peerHome, "topics", "mirror-root");
  await write(path.join(dir, "meta"), "agent=claude\n");
  await write(path.join(dir, "board.db"), "not a sqlite database\n");
  await write(
    path.join(dir, "board.jsonl"),
    `${JSON.stringify({
      seq: 4,
      time: "2026-12-22T10:00:00+08:00",
      from: "claude",
      topic: "mirror-root",
      kind: "post",
      reply_to: 2,
      task_id: 9,
      full_len: 900,
      text: "mirror body",
    })}\n`,
  );
  await write(
    path.join(dir, "tasks.json"),
    JSON.stringify({
      topic: "mirror-root",
      tasks: [
        {
          id: 9,
          parent_id: 2,
          title: "mirror task",
          body: "b",
          status: "proved",
          owner: "mirror-root",
          result: "ok",
          verify_cmd: "pytest -q",
          verify_cwd: "/tmp/proj",
          created_at: "c",
          updated_at: "u",
        },
      ],
    }),
  );

  const store = new PeerStore({ peerHome, procInspector: inspectorFor() });
  const detail = await store.getTopic("mirror-root");

  assert.deepEqual(detail.boardEntries, [
    {
      seq: 4,
      time: "2026-12-22T10:00:00+08:00",
      from: "claude",
      topic: "mirror-root",
      kind: "post",
      replyTo: 2,
      taskId: 9,
      fullLen: 900,
      text: "mirror body",
    },
  ]);
  assert.equal(detail.boardTasks.length, 1);
  assert.equal(detail.boardTasks[0].parentId, 2);
  assert.equal(detail.boardTasks[0].verifyCmd, "pytest -q");
  assert.equal(detail.boardTasks[0].verifyCwd, "/tmp/proj");
});

test("overview adds closedAt/mergedAt/hasBoard/boardSummary and keeps stats.usage shape", async (t) => {
  const { peerHome } = await fixture(t);
  const rootDir = path.join(peerHome, "topics", "discuss-20261222-100000");
  const branchDir = path.join(peerHome, "topics", "discuss-20261222-100000.b1-one");
  await write(path.join(rootDir, "meta"), "agent=claude\n");
  const boardLines = [
    JSON.stringify({
      seq: 1,
      time: "2026-12-22T10:00:00+08:00",
      from: "claude",
      topic: "discuss-20261222-100000",
      kind: "post",
      text: "first",
    }),
    JSON.stringify({
      seq: 2,
      time: "2026-12-22T10:01:00+08:00",
      from: "claude",
      topic: "discuss-20261222-100000",
      kind: "converge",
      text: "done",
    }),
  ];
  await write(path.join(rootDir, "board.jsonl"), boardLines.join("\n"));
  await write(
    path.join(rootDir, "tasks.json"),
    JSON.stringify({
      tasks: [
        { id: 1, status: "proved" },
        { id: 2, status: "open" },
      ],
    }),
  );
  await write(path.join(branchDir, "meta"), "agent=claude\n");
  await write(path.join(branchDir, "parent"), "discuss-20261222-100000\n");
  await write(path.join(branchDir, "closed"), "2026-12-22 10:30:00 CST\n");
  await write(
    path.join(branchDir, "state.json"),
    JSON.stringify({ merged_at: "2026-12-22 10:20:00 CST" }),
  );
  const closedMs = Date.UTC(2030, 0, 1);
  await setMtime(path.join(branchDir, "closed"), closedMs);

  const dbOnlyDir = path.join(peerHome, "topics", "db-only");
  await write(path.join(dbOnlyDir, "meta"), "agent=claude\n");
  await write(
    path.join(dbOnlyDir, "board.db"),
    "corrupt but overview must never open SQLite\n",
  );

  const plainDir = path.join(peerHome, "topics", "plain-topic");
  await write(path.join(plainDir, "meta"), "agent=codex\n");
  const usageMs = Date.UTC(2030, 0, 2);
  await write(
    path.join(plainDir, "usage.jsonl"),
    JSON.stringify({
      turn: 1,
      time: "2026-12-22T10:00:00+08:00",
      input_tokens: 10,
      output_tokens: 5,
      duration_ms: 20,
    }),
  );
  await setMtime(path.join(plainDir, "usage.jsonl"), usageMs);

  const store = new PeerStore({ peerHome, procInspector: inspectorFor() });
  const overview = await store.getOverview();
  const byName = Object.fromEntries(overview.topics.map((topic) => [topic.name, topic]));

  assert.equal(byName["discuss-20261222-100000"].hasBoard, true);
  assert.deepEqual(byName["discuss-20261222-100000"].boardSummary, {
    posts: 2,
    tasksTotal: 2,
    tasksDone: 1,
    converged: true,
    convergeState: "converged",
    tasks: [
      { id: 1, parentId: null, dependsOn: [], title: "", status: "proved", owner: null },
      { id: 2, parentId: null, dependsOn: [], title: "", status: "open", owner: null },
    ],
    peerLinks: [],
  });
  assert.equal(byName["discuss-20261222-100000"].closedAt, null);
  assert.equal(byName["discuss-20261222-100000"].mergedAt, null);
  assert.equal(byName["discuss-20261222-100000.b1-one"].hasBoard, false);
  assert.equal(byName["discuss-20261222-100000.b1-one"].boardSummary, null);
  assert.equal(
    byName["discuss-20261222-100000.b1-one"].closedAt,
    "2026-12-22 10:30:00 CST",
  );
  assert.equal(
    byName["discuss-20261222-100000.b1-one"].mergedAt,
    "2026-12-22 10:20:00 CST",
  );
  assert.equal(
    byName["discuss-20261222-100000.b1-one"].updatedAt,
    new Date(closedMs).toISOString(),
  );
  assert.equal(byName["db-only"].hasBoard, true);
  assert.deepEqual(byName["db-only"].boardSummary, {
    posts: 0,
    tasksTotal: 0,
    tasksDone: 0,
    converged: false,
    convergeState: "none",
    tasks: [],
    peerLinks: [],
  });
  assert.equal(byName["plain-topic"].hasBoard, false);
  assert.equal(byName["plain-topic"].boardSummary, null);
  assert.equal(byName["plain-topic"].updatedAt, new Date(usageMs).toISOString());
  assert.deepEqual(Object.keys(overview.stats.usage), [
    "turns",
    "inputTokens",
    "outputTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "totalTokens",
    "costUsd",
    "durationMs",
  ]);

  // boardSummary cache must invalidate when the mirror grows.
  await write(
    path.join(rootDir, "board.jsonl"),
    [
      ...boardLines,
      JSON.stringify({
        seq: 3,
        time: "2026-12-22T10:02:00+08:00",
        from: "claude",
        topic: "discuss-20261222-100000",
        kind: "post",
        text: "third",
      }),
    ].join("\n"),
  );
  const refreshed = await store.getOverview();
  const refreshedRoot = refreshed.topics.find(
    (topic) => topic.name === "discuss-20261222-100000",
  );
  assert.equal(refreshedRoot.boardSummary.posts, 3);
});

test("getOrchestration merges the branch family with timeline, edges, stages, board and artifacts", async (t) => {
  const { peerHome } = await fixture(t);
  const rootName = "discuss-20261222-200000";
  const rootDir = path.join(peerHome, "topics", rootName);
  const alphaName = `${rootName}.b1-alpha`;
  const betaName = `${rootName}.b2-beta`;
  const gammaName = `${rootName}.b3-gamma`;
  const alphaDir = path.join(peerHome, "topics", alphaName);
  const betaDir = path.join(peerHome, "topics", betaName);
  const gammaDir = path.join(peerHome, "topics", gammaName);

  await write(path.join(rootDir, "meta"), "agent=claude\n");
  await write(
    path.join(rootDir, "state.json"),
    JSON.stringify({
      goal: "ship orchestration board",
      summary: "all branches converged",
      status: "waiting",
    }),
  );
  await write(
    path.join(rootDir, "branches"),
    `${[alphaName, betaName, gammaName].join("\n")}\n`,
  );
  await write(
    path.join(rootDir, "plan.md"),
    [
      "# plan",
      "",
      "| 节点 | 做什么 | agent | 依赖 | 读写 | 状态 |",
      "|---|---|---|---|---|---|",
      "| n1 | inspect | claude | - | r | 完成 |",
      "| n2 | build | codex | n1 | w | 进行中 |",
      "",
    ].join("\n"),
  );
  const reportText = "# discuss report\nconverged\n";
  await write(path.join(rootDir, "discuss-20261222-200500.md"), reportText);
  await write(path.join(rootDir, "spawn-20261222-195900.md"), "spawn report\n");

  const longProof = `proof start\n${"y".repeat(600)}\nPROOF_END_MARKER`;
  await writeBoardDb(path.join(rootDir, "board.db"), {
    posts: [
      {
        seq: 1,
        time: "2026-12-22T10:00:00+08:00",
        author: "agy",
        topic: rootName,
        kind: "fork",
        body: "split work",
      },
      {
        seq: 2,
        time: "2026-12-22T10:01:00+08:00",
        author: alphaName,
        topic: alphaName,
        kind: "post",
        body: "alpha progress",
      },
      {
        seq: 3,
        time: "2026-12-22T10:02:00+08:00",
        author: betaName,
        topic: betaName,
        kind: "reply",
        reply_to: 2,
        body: "beta replies to alpha",
      },
      {
        seq: 4,
        time: "2026-12-22T10:03:00+08:00",
        author: alphaName,
        topic: alphaName,
        kind: "proof",
        task_id: 2,
        body: longProof,
      },
      {
        seq: 5,
        time: "2026-12-22T10:05:00+08:00",
        author: rootName,
        topic: rootName,
        kind: "converge",
        body: "converged",
      },
    ],
    tasks: [
      {
        id: 1,
        parent_id: null,
        title: "root task",
        body: "split root",
        status: "split",
        owner: rootName,
        result: "",
        verify_cmd: "",
        verify_cwd: "",
        created_at: "c1",
        updated_at: "u1",
      },
      {
        id: 2,
        parent_id: 1,
        title: "alpha proof",
        body: "prove alpha",
        status: "proved",
        owner: alphaName,
        result: "verified",
        verify_cmd: "npm run test:node",
        verify_cwd: "/repo",
        created_at: "c2",
        updated_at: "u2",
      },
      {
        id: 3,
        parent_id: 1,
        title: "beta proof",
        body: "prove beta",
        status: "claimed",
        owner: betaName,
        result: "",
        verify_cmd: "go test ./...",
        verify_cwd: "/repo",
        created_at: "c3",
        updated_at: "u3",
      },
      {
        id: 4,
        parent_id: null,
        title: "unowned task",
        body: "",
        status: "open",
        owner: "",
        result: "",
        verify_cmd: "",
        verify_cwd: "",
        created_at: "c4",
        updated_at: "u4",
      },
    ],
  });

  // b1-alpha: two usage.jsonl rounds, merged; round 2 hit a quota fallback.
  await write(path.join(alphaDir, "meta"), "agent=claude\n");
  await write(path.join(alphaDir, "parent"), `${rootName}\n`);
  await write(path.join(alphaDir, "merged"), "2026-12-22 10:02:00 CST\n");
  await write(path.join(alphaDir, "task"), "prove alpha\n");
  await write(
    path.join(alphaDir, "usage.jsonl"),
    [
      JSON.stringify({
        turn: 1,
        time: "2026-12-20T10:00:10+08:00",
        agent: "claude",
        model: "opus",
        input_tokens: 100,
        output_tokens: 20,
        cache_read_tokens: 40,
        cost_usd: 0.01,
        duration_ms: 5000,
      }),
      JSON.stringify({
        turn: 2,
        time: "2026-12-20T10:01:10+08:00",
        agent: "claude",
        model: "sonnet",
        input_tokens: 50,
        output_tokens: 10,
        cost_usd: 0.02,
        duration_ms: 4000,
      }),
    ].join("\n"),
  );
  await write(path.join(alphaDir, "raw", "001-claude.log"), "round one\n");
  await write(path.join(alphaDir, "raw", "001-claude.log.answer"), "done\n");
  await write(path.join(alphaDir, "raw", "002-claude.log"), "round two\n");
  await write(path.join(alphaDir, "raw", "002-claude.log.answer"), "done\n");
  await write(path.join(alphaDir, "raw", "002-claude.log.quota"), "{}\n");

  // b2-beta: live running round with no usage.jsonl -> raw fallback + active span.
  await write(path.join(betaDir, "meta"), "agent=codex\n");
  await write(path.join(betaDir, "parent"), `${rootName}\n`);
  await write(path.join(betaDir, "task"), "prove beta\n");
  await write(path.join(betaDir, "lock", "pid"), "9500\n");
  await write(path.join(betaDir, "lock", "info"), "agent=codex\ncwd=/work/beta\n");
  await write(path.join(betaDir, "lock", "round"), "sid=9501\ntoken=beta-token\n");
  await write(path.join(betaDir, "raw", "001-codex.log"), '{"type":"turn.started"}\n');

  // b3-gamma: transcript-only timestamps (CST) fallback; overlaps alpha round 2.
  await write(path.join(gammaDir, "meta"), "agent=claude\n");
  await write(path.join(gammaDir, "parent"), `${rootName}\n`);
  await write(
    path.join(gammaDir, "transcript.md"),
    [
      "",
      "## 2026-12-20 10:01:08 CST · user → claude",
      "",
      "> alpha is proving the cap",
      "",
      "## 2026-12-20 10:01:20 CST · claude",
      "",
      "> done",
      "",
    ].join("\n"),
  );

  const fixedNow = Date.now();
  const store = new PeerStore({
    peerHome,
    now: () => new Date(fixedNow),
    procInspector: inspectorFor({
      processes: {
        9500: runningProcess("bash /tmp/peer.sh ask beta"),
      },
    }),
  });
  await setMtime(path.join(betaDir, "raw", "001-codex.log"), fixedNow - 5_000);

  const fromRoot = await store.getOrchestration(rootName);
  const fromBranch = await store.getOrchestration(alphaName);

  assert.equal(fromBranch.requestedTopic, alphaName);
  assert.equal(fromBranch.rootTopic, rootName);
  assert.equal(fromRoot.requestedTopic, rootName);
  assert.equal(fromRoot.rootTopic, rootName);
  assert.equal(fromRoot.mode, "discuss_async");
  assert.equal(fromRoot.goal, "ship orchestration board");
  assert.equal(fromRoot.summaryText, "all branches converged");
  assert.deepEqual(
    fromRoot.nodes.map((node) => [node.name, node.role, node.label]),
    [
      [rootName, "root", rootName],
      [alphaName, "branch", "b1-alpha"],
      [betaName, "branch", "b2-beta"],
      [gammaName, "branch", "b3-gamma"],
    ],
  );
  assert.deepEqual(
    fromBranch.nodes.map((node) => node.name),
    fromRoot.nodes.map((node) => node.name),
  );
  assert.deepEqual(fromBranch.metrics, fromRoot.metrics);

  const nodes = Object.fromEntries(fromRoot.nodes.map((node) => [node.name, node]));
  assert.equal(nodes[alphaName].status, "merged");
  assert.equal(nodes[alphaName].model, "sonnet");
  assert.equal(nodes[alphaName].task, "prove alpha");
  assert.deepEqual(nodes[alphaName].taskIds, [2]);
  assert.equal(nodes[alphaName].postCount, 2);
  assert.equal(nodes[alphaName].mergedAt, "2026-12-22 10:02:00 CST");
  assert.equal(nodes[alphaName].isRunning, false);
  assert.equal(nodes[alphaName].durationMs, 65_000);
  assert.equal(
    nodes[alphaName].startAt,
    new Date(Date.parse("2026-12-20T10:00:05+08:00")).toISOString(),
  );
  assert.equal(
    nodes[alphaName].endAt,
    new Date(Date.parse("2026-12-20T10:01:10+08:00")).toISOString(),
  );
  assert.equal(nodes[alphaName].hasError, false);

  assert.equal(nodes[betaName].status, "running");
  assert.equal(nodes[betaName].isRunning, true);
  assert.equal(nodes[betaName].runningElapsedSec, 120);
  assert.equal(nodes[betaName].durationMs, 120_000);
  assert.deepEqual(nodes[betaName].taskIds, [3]);

  assert.equal(nodes[gammaName].durationMs, 13_000);
  assert.deepEqual(nodes[gammaName].taskIds, []);
  assert.equal(nodes[gammaName].closedAt, null);

  assert.deepEqual(
    fromRoot.stages.map((stage) => stage.key),
    ["dispatch", "execute", "board", "converge"],
  );
  assert.deepEqual(
    fromRoot.stages.map((stage) => stage.status),
    ["done", "active", "done", "done"],
  );
  assert.ok(fromRoot.stages.every((stage) => stage.label && stage.detail));

  assert.equal(fromRoot.metrics.nodeCount, 4);
  assert.equal(fromRoot.metrics.branchCount, 3);
  assert.equal(fromRoot.metrics.runningCount, 1);
  assert.equal(fromRoot.metrics.failedCount, 0);
  assert.equal(fromRoot.metrics.mergedCount, 1);
  assert.equal(fromRoot.metrics.peakConcurrency, 2);
  assert.equal(fromRoot.metrics.wallDurationMs, fromRoot.timeWindow.durationMs);
  assert.equal(fromRoot.metrics.medianBranchDurationMs, 65_000);
  assert.equal(fromRoot.metrics.postsCount, 5);
  assert.equal(fromRoot.metrics.tasksTotal, 4);
  assert.equal(fromRoot.metrics.tasksDone, 1);
  assert.equal(fromRoot.metrics.converged, true);
  assert.deepEqual(fromRoot.metrics.usage, {
    turns: 2,
    inputTokens: 150,
    outputTokens: 30,
    cacheReadTokens: 40,
    cacheWriteTokens: 0,
    totalTokens: 180,
    costUsd: 0.03,
    durationMs: 9000,
  });

  const points = [];
  for (const item of fromRoot.timeline) points.push(item.startMs, item.endMs);
  for (const tick of fromRoot.boardTicks) {
    if (Number.isFinite(tick.timeMs)) points.push(tick.timeMs);
  }
  assert.equal(fromRoot.timeWindow.startMs, Math.min(...points));
  assert.equal(fromRoot.timeWindow.endMs, Math.max(...points));
  assert.equal(
    fromRoot.timeWindow.durationMs,
    fromRoot.timeWindow.endMs - fromRoot.timeWindow.startMs,
  );

  const alphaSpans = fromRoot.timeline.filter((item) => item.topic === alphaName);
  assert.equal(alphaSpans.length, 2);
  assert.deepEqual(
    alphaSpans.map((item) => [
      item.round,
      item.status,
      item.tokens,
      item.costUsd,
      item.estimated,
      item.model,
      item.logFile,
    ]),
    [
      [1, "done", 120, 0.01, false, "opus", "001-claude.log"],
      [2, "fallback", 60, 0.02, false, "sonnet", "002-claude.log"],
    ],
  );
  assert.equal(alphaSpans[0].startMs, Date.parse("2026-12-20T10:00:05+08:00"));
  assert.equal(alphaSpans[0].endMs, Date.parse("2026-12-20T10:00:10+08:00"));
  assert.equal(alphaSpans[0].durationMs, 5000);

  const betaActive = fromRoot.timeline.find(
    (item) => item.id === `${betaName}:active`,
  );
  assert.ok(betaActive);
  assert.equal(betaActive.status, "running");
  assert.equal(betaActive.startMs, fixedNow - 120_000);
  assert.equal(betaActive.endMs, fixedNow);
  assert.equal(betaActive.estimated, false);
  const betaRaw = fromRoot.timeline.find(
    (item) => item.topic === betaName && item.id !== `${betaName}:active`,
  );
  assert.equal(betaRaw.estimated, true);
  assert.equal(betaRaw.status, "running");
  assert.ok(betaRaw.durationMs >= 1000);

  const gammaSpans = fromRoot.timeline.filter((item) => item.topic === gammaName);
  assert.equal(gammaSpans.length, 2);
  assert.equal(gammaSpans[0].startMs, Date.parse("2026-12-20T10:01:08+08:00"));
  assert.equal(gammaSpans[0].endMs, Date.parse("2026-12-20T10:01:20+08:00"));
  assert.equal(gammaSpans[0].durationMs, 12_000);
  assert.equal(gammaSpans[1].durationMs, 1_000);
  assert.ok(gammaSpans.every((item) => item.estimated === true));

  const rootSpans = fromRoot.timeline.filter((item) => item.topic === rootName);
  assert.equal(rootSpans.length, 1);
  assert.equal(rootSpans[0].estimated, true);
  assert.ok(rootSpans[0].durationMs >= 1000);

  const hasEdge = (kind, from, to, active) =>
    fromRoot.edges.some(
      (edge) =>
        edge.kind === kind &&
        edge.from === from &&
        edge.to === to &&
        (active === undefined || edge.active === active),
    );
  assert.equal(hasEdge("dispatch", rootName, alphaName, false), true);
  assert.equal(hasEdge("dispatch", rootName, betaName, true), true);
  assert.equal(hasEdge("dispatch", rootName, gammaName, false), true);
  assert.equal(hasEdge("board_task", rootName, alphaName), true);
  assert.equal(hasEdge("board_task", rootName, betaName, true), true);
  assert.equal(hasEdge("board_post", alphaName, betaName), true);
  assert.equal(hasEdge("merge", alphaName, rootName), true);
  assert.equal(hasEdge("converge", alphaName, rootName), true);
  assert.equal(hasEdge("converge", gammaName, rootName), true);
  assert.equal(hasEdge("plan_dep", "n1", "n2"), true);
  assert.ok(
    fromRoot.edges.every(
      (edge) => edge.id && edge.kind && typeof edge.label === "string",
    ),
  );

  assert.equal(fromRoot.board.source, "sqlite");
  assert.equal(fromRoot.board.head, 5);
  assert.deepEqual(fromRoot.board.counts, {
    open: 1,
    claimed: 1,
    proved: 1,
    refuted: 0,
    split: 1,
    done: 0,
  });
  assert.equal(fromRoot.board.posts.length, 5);
  assert.equal(fromRoot.board.posts[3].text, longProof);
  assert.equal(fromRoot.board.posts[3].fullLen, longProof.length);
  assert.equal(fromRoot.board.posts[2].replyTo, 2);
  assert.equal(fromRoot.board.tasks[1].verifyCmd, "npm run test:node");
  assert.equal(fromRoot.board.tasks[1].verifyCwd, "/repo");
  assert.equal(fromRoot.board.tasks[1].parentId, 1);

  assert.equal(fromRoot.boardTicks.length, 5);
  assert.equal(fromRoot.boardTicks[2].seq, 3);
  assert.equal(fromRoot.boardTicks[2].replyTo, 2);
  assert.equal(fromRoot.boardTicks[2].author, betaName);
  assert.equal(
    fromRoot.boardTicks[2].timeMs,
    Date.parse("2026-12-22T10:02:00+08:00"),
  );
  assert.ok(fromRoot.boardTicks[3].preview.endsWith("…"));
  assert.ok(fromRoot.boardTicks[3].preview.length <= 120);

  assert.deepEqual(
    fromRoot.plan.nodes.map((node) => node.node),
    ["n1", "n2"],
  );
  const report = fromRoot.artifacts.find(
    (item) => item.name === "discuss-20261222-200500.md",
  );
  assert.ok(report);
  assert.equal(report.bytes, Buffer.byteLength(reportText));
  assert.ok(
    fromRoot.artifacts.some((item) => item.name === "spawn-20261222-195900.md"),
  );
  assert.ok(!fromRoot.artifacts.some((item) => item.name === "plan.md"));
  assert.match(report.mtime, /^\d{4}-\d{2}-\d{2}T/);
});

test("getOrchestration detects solo, fork, plan, spawn, discuss and async modes", async (t) => {
  const { peerHome } = await fixture(t);
  const store = new PeerStore({ peerHome, procInspector: inspectorFor() });

  const soloDir = path.join(peerHome, "topics", "solo-topic");
  await write(path.join(soloDir, "meta"), "agent=codex\n");

  const forkRoot = path.join(peerHome, "topics", "fork-root");
  await write(path.join(forkRoot, "meta"), "agent=codex\n");
  await write(path.join(forkRoot, "branches"), "fork-root.b1-x\n");
  await write(
    path.join(peerHome, "topics", "fork-root.b1-x", "meta"),
    "agent=qoder\n",
  );
  await write(
    path.join(peerHome, "topics", "fork-root.b1-x", "parent"),
    "fork-root\n",
  );

  const planDir = path.join(peerHome, "topics", "plan-topic");
  await write(path.join(planDir, "meta"), "agent=codex\n");
  await write(
    path.join(planDir, "plan.md"),
    [
      "| 节点 | 任务 | agent | 依赖 | 读写 | 状态 |",
      "|---|---|---|---|---|---|",
      "| a | one | codex | - | r | 待办 |",
      "| b | two | qoder | a | w | 待办 |",
      "",
    ].join("\n"),
  );

  await write(
    path.join(peerHome, "topics", "spawn-20260101-000000", "meta"),
    "agent=codex\n",
  );
  await write(
    path.join(peerHome, "topics", "discuss-20260101-000000", "meta"),
    "agent=codex\n",
  );
  const markerDir = path.join(peerHome, "topics", "marker-topic");
  await write(path.join(markerDir, "meta"), "agent=codex\n");
  await write(
    path.join(markerDir, "state.json"),
    JSON.stringify({ goal: "run with --async workers" }),
  );

  const solo = await store.getOrchestration("solo-topic");
  assert.equal(solo.mode, "solo");
  assert.equal(solo.rootTopic, "solo-topic");
  assert.equal(solo.board.source, "none");
  assert.equal(solo.board.head, 0);
  assert.deepEqual(solo.board.counts, {
    open: 0,
    claimed: 0,
    proved: 0,
    refuted: 0,
    split: 0,
    done: 0,
  });
  assert.equal(solo.nodes.length, 1);
  assert.equal(solo.nodes[0].role, "root");
  assert.equal(solo.timeline.length, 1);
  assert.equal(solo.timeline[0].estimated, true);
  assert.ok(solo.timeline[0].durationMs >= 1000);
  assert.deepEqual(
    solo.stages.map((stage) => stage.status),
    ["idle", "idle", "idle", "idle"],
  );
  assert.deepEqual(solo.edges, []);

  const fork = await store.getOrchestration("fork-root.b1-x");
  assert.equal(fork.mode, "fork");
  assert.equal(fork.rootTopic, "fork-root");
  assert.equal(fork.requestedTopic, "fork-root.b1-x");
  assert.equal(fork.metrics.branchCount, 1);
  assert.equal(
    fork.edges.some(
      (edge) => edge.kind === "dispatch" && edge.to === "fork-root.b1-x",
    ),
    true,
  );

  const plan = await store.getOrchestration("plan-topic");
  assert.equal(plan.mode, "plan");
  assert.equal(
    plan.edges.filter((edge) => edge.kind === "plan_dep").length,
    1,
  );

  assert.equal(
    (await store.getOrchestration("spawn-20260101-000000")).mode,
    "spawn",
  );
  assert.equal(
    (await store.getOrchestration("discuss-20260101-000000")).mode,
    "discuss",
  );
  assert.equal(
    (await store.getOrchestration("marker-topic")).mode,
    "discuss_async",
  );
});

test("watched PeerStore caches overview and orchestration snapshots and invalidates on updates", async (t) => {
  const { peerHome } = await fixture(t);
  const rootDir = path.join(peerHome, "topics", "cache-root");
  await write(path.join(rootDir, "meta"), "agent=claude\nsession=s1\ncwd=/work/app\n");

  const store = new PeerStore({
    peerHome,
    procInspector: inspectorFor(),
    watch: true,
    reconcileIntervalMs: 60_000,
  });
  t.after(() => store.close());

  const snap1 = await store.getOverviewSnapshot();
  assert.equal(snap1.payload.topics.length, 1);
  assert.equal(snap1.revision, 1);
  assert.equal(snap1.payload.bootId, store.bootId);
  assert.ok(Buffer.isBuffer(snap1.jsonBuffer));
  assert.ok(
    snap1.sseFrame
      .toString("utf8")
      .includes(`id: ${store.bootId}:1\nevent: overview\n`),
  );

  // Steady-state hit returns the exact same cached snapshot object & Buffer (0 syscalls)
  const snap2 = await store.getOverviewSnapshot();
  assert.strictEqual(snap2, snap1);

  // Orchestration snapshot caches per revision and returns same Buffer
  const orch1 = await store.getOrchestrationSnapshot("cache-root");
  const orch2 = await store.getOrchestrationSnapshot("cache-root");
  assert.strictEqual(orch2, orch1);

  // Adding a new topic + invalidating increments revision and refreshes incrementally
  const secondDir = path.join(peerHome, "topics", "cache-second");
  await write(path.join(secondDir, "meta"), "agent=codex\nsession=s2\ncwd=/work/app\n");
  store.invalidate();

  const snap3 = await store.getOverviewSnapshot();
  assert.equal(snap3.payload.topics.length, 2);
  assert.equal(snap3.revision, 2);
  assert.notStrictEqual(snap3, snap1);
});

test("claude stream-json parser maps init/thinking/tool_use/tool_result/text/result and skips hook noise", () => {
  const sample = [
    JSON.stringify({ type: "system", subtype: "hook_started", hook_name: "SessionStart:startup" }),
    JSON.stringify({ type: "system", subtype: "init", model: "group/deepseek1214[1m]", session_id: "sid-1" }),
    '[claude-code:unrecognized_model] {"model":"group/deepseek1214[1m]"}',
    JSON.stringify({ type: "system", subtype: "thinking_tokens", tokens: 42 }),
    JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "thinking", thinking: "checking lock logic" },
          { type: "tool_use", name: "Bash", input: { command: "ls" } },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "t1", content: "ok", is_error: false }],
      },
    }),
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "PONG" }] },
    }),
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "PONG",
      total_cost_usd: 0.1234,
      usage: { input_tokens: 100, output_tokens: 12 },
    }),
  ].join("\n");

  const events = parseLogText(sample, { agent: "claude" });
  assert.deepEqual(
    events.map((e) => e.kind),
    ["session", "thinking", "tool_use", "tool_result", "text", "usage"],
  );
  assert.equal(events[2].title, "Bash");
  assert.equal(events[4].detail, "PONG");
  assert.ok(events[5].detail.includes("cost=$0.1234"));
});

test("stalled and deadlock detection avoid false positives for queued/buffered/current-round/ps-unknown and catch PID reuse", async (t) => {
  const { peerHome } = await fixture(t);
  const now = Date.parse("2026-12-24T12:00:00.000Z");

  // 1) Resource queuing >300s with old previous-turn log must NOT stall.
  const queueDir = path.join(peerHome, "topics", "queued-topic");
  await write(path.join(queueDir, "meta"), "agent=claude\n");
  await write(path.join(queueDir, "lock", "pid"), "6101\n");
  await write(path.join(queueDir, "lock", "info"), "agent=claude\nuses=deploy\noutput_mode=stream\n");
  await write(
    path.join(queueDir, "lock", "phase"),
    `phase=queue_resources\nupdated=${Math.floor((now - 420_000) / 1000)}\n`,
  );
  const oldLog = path.join(queueDir, "raw", "001-claude.log");
  await write(oldLog, "old turn\n");
  await setMtime(oldLog, now - 900_000);

  // 2) Buffered adapter (qoder) >300s without log writes must NOT stall.
  const bufDir = path.join(peerHome, "topics", "buffered-topic");
  await write(path.join(bufDir, "meta"), "agent=qoder\n");
  await write(path.join(bufDir, "lock", "pid"), "6102\n");
  await write(path.join(bufDir, "lock", "info"), "agent=qoder\noutput_mode=buffered\n");
  const bufLog = path.join(bufDir, "raw", "001-qoder.log");
  await write(bufLog, "");
  await setMtime(bufLog, now - 600_000);

  // 3) Current-round raw_file anchor ignores stale previous-turn log mtime.
  const anchorDir = path.join(peerHome, "topics", "anchor-topic");
  await write(path.join(anchorDir, "meta"), "agent=claude\n");
  await write(path.join(anchorDir, "lock", "pid"), "6103\n");
  await write(path.join(anchorDir, "lock", "info"), "agent=claude\noutput_mode=stream\n");
  await write(
    path.join(anchorDir, "lock", "phase"),
    `phase=running\nraw_file=002-claude.log\nupdated=${Math.floor((now - 15_000) / 1000)}\n`,
  );
  const prevTurnLog = path.join(anchorDir, "raw", "001-claude.log");
  await write(prevTurnLog, "turn 1\n");
  await setMtime(prevTurnLog, now - 900_000);

  // 4) ps unknown/error must NOT produce false deadlock.
  const unknownDir = path.join(peerHome, "topics", "ps-unknown-topic");
  await write(path.join(unknownDir, "meta"), "agent=claude\n");
  await write(path.join(unknownDir, "lock", "pid"), "6104\n");

  // 5) PID reused by another peer-bin with different start-time fingerprint IS detected as stale lock.
  const reusedDir = path.join(peerHome, "topics", "pid-reused-topic");
  await write(path.join(reusedDir, "meta"), "agent=claude\n");
  await write(path.join(reusedDir, "lock", "pid"), "6105\n");
  await write(
    path.join(reusedDir, "lock", "owner"),
    "pid=6105\nstart=Mon Jan 01 00:00:00 2025\ncreated=1700000000\n",
  );

  const store = new PeerStore({
    peerHome,
    now: () => new Date(now),
    procInspector: {
      async inspectProcess(pid) {
        if (pid === 6104) return { unknown: true, error: "ps timeout" };
        if (pid === 6105) {
          return {
            pid: 6105,
            stat: "Ss+",
            etime: "00:10",
            lstart: "Thu Dec 24 11:59:50 2026",
            command: "/Users/expo/.local/bin/peer-bin say claude",
          };
        }
        return {
          pid,
          stat: "Ss+",
          etime: "07:00",
          command: "/Users/expo/.local/bin/peer-bin say claude",
        };
      },
      async listChildren() {
        return [];
      },
    },
  });

  const overview = await store.getOverview();
  const byName = Object.fromEntries(overview.topics.map((item) => [item.name, item]));

  assert.equal(byName["queued-topic"].status, "running");
  assert.equal(byName["queued-topic"].running.stalled, false);
  assert.equal(byName["queued-topic"].running.phase, "queue_resources");

  assert.equal(byName["buffered-topic"].status, "running");
  assert.equal(byName["buffered-topic"].running.stalled, false);
  assert.equal(byName["buffered-topic"].running.outputMode, "buffered");

  assert.equal(byName["anchor-topic"].status, "running");
  assert.equal(byName["anchor-topic"].running.stalled, false);
  assert.equal(byName["anchor-topic"].running.lastLogAgeSec, 15);

  assert.equal(byName["ps-unknown-topic"].status, "running");
  assert.equal(byName["ps-unknown-topic"].deadlock, null);
  assert.equal(byName["ps-unknown-topic"].running.inspectWarning, "ps timeout");

  assert.equal(byName["pid-reused-topic"].status, "deadlock");
  assert.equal(byName["pid-reused-topic"].deadlock.reason, "pid-reused");

  assert.equal(isPeerScriptCommand("bash /tmp/peer-shim.sh say claude"), true);
  assert.equal(isPeerScriptCommand("env PEER_HOME=/tmp /usr/local/bin/peer-bin say claude"), true);

  // 6) openRawView flushes an unterminated trailing line without trailing newline
  const partialLog = path.join(anchorDir, "raw", "002-claude.log");
  await write(
    partialLog,
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "FINAL_NO_NL" }] } }),
  );
  const rawPayload = await store.getRaw("anchor-topic", "002-claude.log");
  assert.equal(rawPayload.events.length, 1);
  assert.equal(rawPayload.events[0].detail, "FINAL_NO_NL");
});

test("semantic updatedAt adopts state.updated_at/logs and ignores dir/meta/branches mtime noise", async (t) => {
  const { peerHome } = await fixture(t);
  const now = Date.parse("2026-12-25T12:00:00.000Z");
  const dir = path.join(peerHome, "topics", "semantic-ts");
  await write(
    path.join(dir, "meta"),
    "agent=claude\nsession=s1\ncwd=/work/r\ncreated=2026-12-01 10:00\n",
  );
  const stateUpdated = "2026-12-20 10:00:00 CST";
  await write(
    path.join(dir, "state.json"),
    JSON.stringify({
      topic: "semantic-ts",
      status: "waiting",
      last_rc: 0,
      updated_at: stateUpdated,
    }),
  );
  await write(path.join(dir, "raw", "001-claude.log"), "round one\n");
  await write(path.join(dir, "raw", "001-claude.log.answer"), "ok\n");
  const logMs = Date.parse("2026-12-21T10:00:00+08:00");
  await setMtime(path.join(dir, "raw", "001-claude.log"), logMs);
  await setMtime(path.join(dir, "state.json"), now - 1000);
  await setMtime(path.join(dir, "meta"), now);
  await write(path.join(dir, "branches"), "semantic-ts.b1\n");
  await setMtime(path.join(dir, "branches"), now);
  await setMtime(dir, now);

  const fallbackDir = path.join(peerHome, "topics", "created-fallback");
  const createdText = "2026-12-01 10:00";
  await write(
    path.join(fallbackDir, "meta"),
    `agent=claude\nsession=s2\ncwd=/work/r\ncreated=${createdText}\n`,
  );
  await setMtime(path.join(fallbackDir, "meta"), now);
  await setMtime(fallbackDir, now);

  const store = new PeerStore({
    peerHome,
    now: () => new Date(now),
    procInspector: inspectorFor(),
  });
  const detail = await store.getTopic("semantic-ts");
  assert.equal(detail.topic.updatedAt, new Date(logMs).toISOString());

  await fs.rm(path.join(dir, "raw", "001-claude.log"));
  await setMtime(dir, now);
  const afterLogRemoved = await store.getTopic("semantic-ts");
  assert.equal(
    afterLogRemoved.topic.updatedAt,
    new Date(Date.UTC(2026, 11, 20, 2, 0, 0)).toISOString(),
  );

  const fallback = await store.getTopic("created-fallback");
  assert.equal(
    fallback.topic.updatedAt,
    new Date(2026, 11, 1, 10, 0, 0).toISOString(),
  );
});

test("compressed .log.gz turn logs keep turns, failureReason, round detail and orchestration stats", async (t) => {
  const { peerHome } = await fixture(t);
  const okDir = path.join(peerHome, "topics", "gz-ok");
  await write(path.join(okDir, "meta"), "agent=claude\nsession=s1\ncwd=/work/r\n");
  await write(
    path.join(okDir, "state.json"),
    JSON.stringify({ topic: "gz-ok", status: "waiting", last_rc: 0 }),
  );
  await write(path.join(okDir, "raw", "001-claude.log.gz"), "compressed-bytes\n");
  await write(path.join(okDir, "raw", "001-claude.log.answer"), "answer text\n");

  const errDir = path.join(peerHome, "topics", "gz-err");
  await write(path.join(errDir, "meta"), "agent=codex\nsession=s2\ncwd=/work/r\n");
  await write(
    path.join(errDir, "state.json"),
    JSON.stringify({ topic: "gz-err", status: "needs_you", last_rc: 2 }),
  );
  await write(path.join(errDir, "raw", "001-codex.log.gz"), "compressed\n");
  await write(path.join(errDir, "raw", "001-codex.log.err"), "fatal compressed boom\n");

  const store = new PeerStore({ peerHome, procInspector: inspectorFor() });
  const okDetail = await store.getTopic("gz-ok");
  assert.equal(okDetail.topic.turns, 1);
  assert.equal(okDetail.topic.status, "idle");
  assert.equal(okDetail.topic.failureReason, null);
  assert.equal(okDetail.rounds.length, 1);
  assert.equal(okDetail.rounds[0].logFile, "001-claude.log.gz");
  assert.equal(okDetail.rounds[0].hasAnswer, true);
  assert.equal(okDetail.rounds[0].hasError, false);

  const errDetail = await store.getTopic("gz-err");
  assert.equal(errDetail.topic.turns, 1);
  assert.equal(errDetail.topic.status, "failed");
  assert.equal(errDetail.topic.failureReason, "error");
  assert.equal(errDetail.rounds.length, 1);
  assert.equal(errDetail.rounds[0].logFile, "001-codex.log.gz");
  assert.equal(errDetail.rounds[0].hasError, true);
  assert.match(errDetail.rounds[0].errPreview, /fatal compressed boom/);

  const orch = await store.getOrchestration("gz-ok");
  const node = orch.nodes.find((item) => item.name === "gz-ok");
  assert.equal(node.turns, 1);
  assert.equal(node.hasError, false);
  const span = orch.timeline.find((item) => item.topic === "gz-ok");
  assert.equal(span.logFile, "001-claude.log.gz");
  assert.equal(span.status, "done");
});

test("topic collector exports compact roundTimes per round log for multi-round topics", async (t) => {
  const { peerHome } = await fixture(t);
  const multiDir = path.join(peerHome, "topics", "round-times");
  await write(path.join(multiDir, "meta"), "agent=claude\nsession=s1\ncwd=/work/r\n");
  await write(
    path.join(multiDir, "state.json"),
    JSON.stringify({ topic: "round-times", status: "waiting", last_rc: 0 }),
  );
  const firstLog = path.join(multiDir, "raw", "001-claude.log");
  const secondLog = path.join(multiDir, "raw", "002-claude.log.gz");
  await write(firstLog, "round one\n");
  await write(secondLog, "compressed round two\n");
  const firstMs = Date.parse("2026-12-20T01:00:00Z");
  const secondMs = Date.parse("2026-12-20T01:05:00Z");
  await setMtime(firstLog, firstMs);
  await setMtime(secondLog, secondMs);

  const singleDir = path.join(peerHome, "topics", "round-single");
  await write(path.join(singleDir, "meta"), "agent=codex\nsession=s2\ncwd=/work/r\n");
  await write(
    path.join(singleDir, "state.json"),
    JSON.stringify({ topic: "round-single", status: "waiting", last_rc: 0 }),
  );
  const singleLog = path.join(singleDir, "raw", "001-codex.log");
  await write(singleLog, "single round\n");
  await setMtime(singleLog, firstMs);

  const emptyDir = path.join(peerHome, "topics", "round-empty");
  await write(path.join(emptyDir, "meta"), "agent=codex\nsession=s3\ncwd=/work/r\n");
  await write(
    path.join(emptyDir, "state.json"),
    JSON.stringify({ topic: "round-empty", status: "waiting", last_rc: 0 }),
  );

  const store = new PeerStore({ peerHome, procInspector: inspectorFor() });
  const multi = await store.getTopic("round-times");
  const firstStat = await fs.stat(firstLog);
  const secondStat = await fs.stat(secondLog);
  assert.deepEqual(multi.topic.roundTimes, [
    { round: 1, mtimeMs: firstStat.mtimeMs },
    { round: 2, mtimeMs: secondStat.mtimeMs },
  ]);

  const single = await store.getTopic("round-single");
  const singleStat = await fs.stat(singleLog);
  assert.deepEqual(single.topic.roundTimes, [
    { round: 1, mtimeMs: singleStat.mtimeMs },
  ]);

  const empty = await store.getTopic("round-empty");
  assert.equal(empty.topic.roundTimes, undefined);
});

test("getOrchestration exposes convergeState tri-state and family effectiveStatus on nodes", async (t) => {
  const { peerHome } = await fixture(t);
  const archiveDir = path.join(peerHome, "topics", "archive-root");
  await write(path.join(archiveDir, "meta"), "agent=claude\n");
  await write(
    path.join(archiveDir, "board.jsonl"),
    `${JSON.stringify({
      seq: 1,
      time: "t1",
      from: "claude",
      topic: "archive-root",
      kind: "post",
      text: "old note",
    })}\n`,
  );

  const anchorDir = path.join(peerHome, "topics", "anchor-root");
  await write(path.join(anchorDir, "meta"), "agent=claude\nsession=anchor\n");
  await write(path.join(anchorDir, "branches"), "anchor-root.b1-live\n");
  await write(
    path.join(anchorDir, "board.jsonl"),
    `${JSON.stringify({
      seq: 1,
      time: "t1",
      from: "anchor-root",
      topic: "anchor-root",
      kind: "post",
      text: "dispatch",
    })}\n`,
  );
  const childDir = path.join(peerHome, "topics", "anchor-root.b1-live");
  const now = Date.now();
  await write(path.join(childDir, "meta"), "agent=codex\n");
  await write(path.join(childDir, "parent"), "anchor-root\n");
  await write(path.join(childDir, "lock", "pid"), "9901\n");
  await write(path.join(childDir, "lock", "info"), "agent=codex\ncwd=/work/r\n");
  await write(path.join(childDir, "lock", "round"), "sid=9902\ntoken=t\n");
  await write(path.join(childDir, "raw", "001-codex.log"), "{}\n");
  await setMtime(path.join(childDir, "raw", "001-codex.log"), now - 2000);

  const store = new PeerStore({
    peerHome,
    now: () => new Date(now),
    procInspector: inspectorFor({
      processes: {
        9901: runningProcess(
          "bash /tmp/peer.sh ask anchor-root.b1-live --agent codex",
        ),
      },
    }),
  });

  const archived = await store.getOrchestration("archive-root");
  assert.equal(archived.convergeState, "none");
  assert.equal(archived.metrics.convergeState, "none");
  assert.equal(archived.metrics.converged, false);

  const anchored = await store.getOrchestration("anchor-root");
  assert.equal(anchored.convergeState, "pending");
  assert.equal(anchored.metrics.convergeState, "pending");
  const rootNode = anchored.nodes.find((node) => node.role === "root");
  assert.equal(rootNode.status, "idle");
  assert.equal(rootNode.effectiveStatus, "running");
  assert.equal(anchored.metrics.rootStatus, "running");
});

test("overview boardSummary exposes task summaries and aggregated peer reply links", async (t) => {
  const { peerHome } = await fixture(t);
  const rootDir = path.join(peerHome, "topics", "round-root");
  await write(path.join(rootDir, "meta"), "agent=claude\n");
  const longTitle = "长标题".repeat(40);
  await write(
    path.join(rootDir, "tasks.json"),
    JSON.stringify({
      tasks: [
        {
          id: 2,
          parent_id: 1,
          depends_on: "3,1",
          title: longTitle,
          status: "claimed",
          owner: "peer-b",
        },
        { id: 1, status: "proved", owner: "peer-a" },
        { id: 3, depends_on: [2], title: "第三项", status: "open" },
      ],
    }),
  );
  const boardLines = [
    { seq: 1, topic: "peer-a", kind: "post", text: "a" },
    { seq: 2, topic: "peer-b", kind: "post", text: "b" },
    { seq: 3, topic: "peer-b", kind: "question", reply_to: 1, text: "q1" },
    { seq: 4, topic: "peer-b", kind: "question", reply_to: 1, text: "q2" },
    { seq: 5, topic: "peer-a", kind: "answer", reply_to: 2, text: "ans" },
    { seq: 6, topic: "peer-a", kind: "post", reply_to: 1, text: "self loop" },
    { seq: 7, topic: "peer-b", kind: "post", reply_to: 99, text: "missing target" },
  ];
  await write(
    path.join(rootDir, "board.jsonl"),
    boardLines.map((line) => JSON.stringify(line)).join("\n"),
  );

  const store = new PeerStore({ peerHome, procInspector: inspectorFor() });
  const overview = await store.getOverview();
  const summary = overview.topics.find((topic) => topic.name === "round-root").boardSummary;

  assert.equal(summary.posts, 7);
  assert.equal(summary.tasksTotal, 3);
  assert.equal(summary.tasks.length, 3);
  assert.deepEqual(summary.tasks[0], {
    id: 1,
    parentId: null,
    dependsOn: [],
    title: "",
    status: "proved",
    owner: "peer-a",
  });
  assert.deepEqual(summary.tasks[1], {
    id: 2,
    parentId: 1,
    dependsOn: [1, 3],
    title: [...longTitle].slice(0, 80).join(""),
    status: "claimed",
    owner: "peer-b",
  });
  assert.equal([...summary.tasks[1].title].length, 80);
  assert.deepEqual(summary.tasks[2], {
    id: 3,
    parentId: null,
    dependsOn: [2],
    title: "第三项",
    status: "open",
    owner: null,
  });
  assert.deepEqual(summary.peerLinks, [
    { fromTopic: "peer-b", toTopic: "peer-a", kind: "question", count: 2 },
    { fromTopic: "peer-a", toTopic: "peer-b", kind: "answer", count: 1 },
  ]);
});

test("readBoardSummaryFast caps tasks and peerLinks at 48 with sorted dependsOn", async (t) => {
  const { peerHome } = await fixture(t);
  const dir = path.join(peerHome, "topics", "cap-root");
  await write(path.join(dir, "meta"), "agent=claude\n");
  const manyTasks = Array.from({ length: 60 }, (_, index) => ({
    id: index + 1,
    depends_on: "2,1",
    title: `任务 ${index + 1}`,
    status: "open",
    owner: `owner-${index + 1}`,
  }));
  await write(path.join(dir, "tasks.json"), JSON.stringify({ tasks: manyTasks }));
  const lines = [];
  let seq = 0;
  for (let i = 1; i <= 60; i += 1) {
    lines.push({ seq: ++seq, from: "seed", topic: `target-${i}`, kind: "post", text: "root" });
  }
  for (let i = 1; i <= 60; i += 1) {
    lines.push({
      seq: ++seq,
      from: `src-${i}`,
      topic: `src-${i}`,
      kind: "reply",
      reply_to: i,
      text: "reply",
    });
  }
  await write(
    path.join(dir, "board.jsonl"),
    lines.map((line) => JSON.stringify(line)).join("\n"),
  );

  const summary = await readBoardSummaryFast(dir, new Set(["board.jsonl", "tasks.json"]));
  assert.equal(summary.tasksTotal, 60);
  assert.equal(summary.tasks.length, 48);
  assert.equal(summary.tasks[0].id, 1);
  assert.equal(summary.tasks[47].id, 48);
  assert.deepEqual(summary.tasks[0].dependsOn, [1, 2]);
  assert.equal(summary.peerLinks.length, 48);
  assert.equal(summary.peerLinks[0].count, 1);
});

test("topic collector parses fork_meta into inheritFrom, readonly and sandboxMode", async (t) => {
  const { peerHome } = await fixture(t);
  const rootDir = path.join(peerHome, "topics", "fork-root");
  await write(path.join(rootDir, "meta"), "agent=claude\n");

  const readonlyDir = path.join(peerHome, "topics", "fork-root.b1-ro");
  await write(path.join(readonlyDir, "meta"), "agent=claude\n");
  await write(path.join(readonlyDir, "parent"), "fork-root\n");
  await write(
    path.join(readonlyDir, "fork_meta"),
    "mode=readonly\nreadonly=1\ninherit=fork-root.b9-src\n",
  );

  const sharedDir = path.join(peerHome, "topics", "fork-root.b2-sh");
  await write(path.join(sharedDir, "meta"), "agent=claude\n");
  await write(path.join(sharedDir, "parent"), "fork-root\n");
  await write(path.join(sharedDir, "fork_meta"), "mode=shared\n");

  const worktreeDir = path.join(peerHome, "topics", "fork-root.b3-wt");
  await write(path.join(worktreeDir, "meta"), "agent=claude\n");
  await write(path.join(worktreeDir, "parent"), "fork-root\n");
  await write(
    path.join(worktreeDir, "fork_meta"),
    "mode=worktree\nreadonly=1\ninherit=fork-root.b9-src\n",
  );

  const legacyDir = path.join(peerHome, "topics", "fork-root.b4-legacy");
  await write(path.join(legacyDir, "meta"), "agent=claude\n");
  await write(path.join(legacyDir, "parent"), "fork-root\n");

  const store = new PeerStore({ peerHome, procInspector: inspectorFor() });
  const overview = await store.getOverview();
  const byName = Object.fromEntries(overview.topics.map((topic) => [topic.name, topic]));

  assert.equal(byName["fork-root"].sandboxMode, null);
  assert.equal(byName["fork-root"].inheritFrom, null);
  assert.equal(byName["fork-root"].readonly, false);

  assert.equal(byName["fork-root.b1-ro"].sandboxMode, "readonly");
  assert.equal(byName["fork-root.b1-ro"].readonly, true);
  assert.equal(byName["fork-root.b1-ro"].inheritFrom, "fork-root.b9-src");

  assert.equal(byName["fork-root.b2-sh"].sandboxMode, "shared");
  assert.equal(byName["fork-root.b2-sh"].readonly, false);
  assert.equal(byName["fork-root.b2-sh"].inheritFrom, null);

  assert.equal(byName["fork-root.b3-wt"].sandboxMode, "worktree");
  assert.equal(byName["fork-root.b3-wt"].readonly, true);
  assert.equal(byName["fork-root.b3-wt"].inheritFrom, "fork-root.b9-src");

  assert.equal(byName["fork-root.b4-legacy"].sandboxMode, "shared");
  assert.equal(byName["fork-root.b4-legacy"].readonly, false);
  assert.equal(byName["fork-root.b4-legacy"].inheritFrom, null);
});

test("topic collector falls back to fork_meta.created when meta.created is absent", async (t) => {
  const { peerHome } = await fixture(t);
  const forkCreated = "2026-12-25T10:00:00+08:00";
  await write(path.join(peerHome, "topics", "fallback-root", "meta"), "agent=claude\n");

  const fallbackDir = path.join(peerHome, "topics", "fallback-root.b1-new");
  await write(path.join(fallbackDir, "meta"), "agent=claude\n");
  await write(path.join(fallbackDir, "parent"), "fallback-root\n");
  await write(
    path.join(fallbackDir, "fork_meta"),
    `mode=shared\ncreated=${forkCreated}\n`,
  );

  const metaDir = path.join(peerHome, "topics", "fallback-root.b2-meta");
  await write(
    path.join(metaDir, "meta"),
    "agent=claude\ncreated=2026-12-01 10:00\n",
  );
  await write(path.join(metaDir, "parent"), "fallback-root\n");
  await write(
    path.join(metaDir, "fork_meta"),
    `mode=shared\ncreated=${forkCreated}\n`,
  );

  const store = new PeerStore({ peerHome, procInspector: inspectorFor() });
  const overview = await store.getOverview();
  const byName = Object.fromEntries(overview.topics.map((topic) => [topic.name, topic]));

  assert.equal(byName["fallback-root.b1-new"].created, forkCreated);
  assert.equal(
    byName["fallback-root.b1-new"].updatedAt,
    new Date(Date.parse(forkCreated)).toISOString(),
  );
  assert.equal(byName["fallback-root.b2-meta"].created, "2026-12-01 10:00");
});

test("agy aliases and stream-json events map to RawEvents", () => {
  assert.equal(detectAgent("001-agy.log"), "agy");
  assert.equal(detectAgent("001-agy-cli.log.gz"), "agy");
  assert.equal(detectAgent("001-antigravity.log"), "agy");
  assert.equal(detectAgent("001-claude-code.log"), "claude");
  assert.equal(detectAgent("001-claudecode.log"), "claude");

  const sample = [
    JSON.stringify({
      event: "init",
      conversation_id: "cid-1",
      init: { model: "gemini-4-neon-high" },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: { step_type: "user_input", state: "DONE" },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_type: "thinking",
        state: "ACTIVE",
        thought_delta: "pondering",
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_type: "tool",
        state: "ACTIVE",
        tool_name: "read_file",
        tool_info: { name: "read_file", parameters: { Path: "/tmp/a.py" } },
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_type: "tool",
        state: "DONE",
        tool_name: "read_file",
        duration_seconds: 1.5,
        tool_info: { name: "read_file", output: "922 lines" },
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_type: "agent_response",
        state: "ACTIVE",
        text_delta: "Linus",
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_type: "agent_response",
        state: "DONE",
        text_delta: "\n",
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          thinking_tokens: 2,
          cache_read_tokens: 3,
        },
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: { step_type: "thinking", state: "DONE", error: "boom" },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_type: "tool",
        state: "ERROR",
        tool_name: "run_command",
        error: "exit 1",
      },
    }),
    JSON.stringify({
      event: "result",
      result: {
        status: "SUCCESS",
        duration_seconds: 3,
        usage: { input_tokens: 20, output_tokens: 4 },
      },
    }),
    JSON.stringify({
      event: "result",
      result: { status: "ERROR", error: "interrupted" },
    }),
  ].join("\n");

  const events = parseLogText(`${sample}\n`, { agent: "agy" });
  assert.deepEqual(
    events.map((item) => item.kind),
    [
      "session",
      "thinking",
      "tool_use",
      "tool_result",
      "text",
      "usage",
      "error",
      "error",
      "status",
      "error",
    ],
  );
  assert.equal(events[0].title, "session init");
  assert.match(events[0].detail, /gemini-4-neon-high · cid-1/);
  assert.equal(events[2].title, "read_file");
  assert.match(events[2].detail, /\/tmp\/a\.py/);
  assert.match(events[3].detail, /duration=1\.50s/);
  assert.match(events[3].detail, /922 lines/);
  assert.equal(events[4].detail, "Linus");
  assert.match(events[5].detail, /input=10 cached=3 output=5/);
  assert.match(events[5].detail, /cached=3/);
  assert.match(events[5].detail, /reasoning=2/);
  assert.match(events[6].detail, /boom/);
  assert.match(events[7].title, /run_command/);
  assert.equal(events[8].title, "result");
  assert.match(events[8].detail, /input=20 output=4/);
  assert.match(events[9].detail, /interrupted/);
});

test("readLogInitModel extracts agy/claude init model from first 4KB including .log.gz", async (t) => {
  const { peerHome } = await fixture(t);
  const agyPath = path.join(peerHome, "raw", "001-agy.log");
  await write(
    agyPath,
    `${JSON.stringify({ event: "init", init: { model: "gemini-4-neon-high" } })}\n${JSON.stringify({ event: "step_update", step_update: { step_type: "user_input" } })}\n`,
  );
  assert.equal(await readLogInitModel(agyPath, "agy"), "gemini-4-neon-high");

  const claudePath = path.join(peerHome, "raw", "001-claude.log");
  await write(
    claudePath,
    `${JSON.stringify({ type: "system", subtype: "hook_started" })}\n${JSON.stringify({ type: "system", subtype: "init", model: "group/deepseek1214[1m]" })}\n`,
  );
  assert.equal(
    await readLogInitModel(claudePath, "claude"),
    "group/deepseek1214[1m]",
  );

  const otherPath = path.join(peerHome, "raw", "001-other.log");
  await write(otherPath, `${JSON.stringify({ model: "generic/model" })}\n`);
  assert.equal(await readLogInitModel(otherPath, "other"), "generic/model");

  const gzPath = path.join(peerHome, "raw", "002-agy.log.gz");
  const gzBody = `${JSON.stringify({ event: "init", init: { model: "gemini-4-carbon-high" } })}\n${"x".repeat(20000)}\n`;
  await write(gzPath, zlib.gzipSync(Buffer.from(gzBody)));
  assert.equal(
    await readLogInitModel(gzPath, "agy"),
    "gemini-4-carbon-high",
  );
  assert.equal(await readLogInitModel(path.join(peerHome, "missing.log"), "agy"), null);
});

test("topic.model resolves usage > state.usage.model > log init.model > active config fallback only", async (t) => {
  const { peerHome } = await fixture(t);
  const now = Date.now();
  const agyInit = `${JSON.stringify({ event: "init", init: { model: "gemini-4-neon-high" } })}\n`;
  const agyNoInit = `${JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: "hi" } })}\n`;

  await write(
    path.join(peerHome, "config"),
    "default_agent=agy\nagy_model=gemini-4-neon-high\nclaude_model=claude/sonnet\n",
  );

  // 1) Historical topic: model comes from 001-agy.log init.model.
  const doneDir = path.join(peerHome, "topics", "agy-done");
  await write(path.join(doneDir, "meta"), "agent=agy\ncwd=/work/agy\n");
  await write(path.join(doneDir, "raw", "001-agy.log"), agyInit);
  await write(path.join(doneDir, "raw", "001-agy.log.answer"), "ok\n");
  await write(
    path.join(doneDir, "state.json"),
    JSON.stringify({ status: "verified", last_rc: 0 }),
  );

  // 2) Historical topic without init model must NOT inherit current config.agy_model.
  const noInitDir = path.join(peerHome, "topics", "agy-no-init-done");
  await write(path.join(noInitDir, "meta"), "agent=agy\ncwd=/work/agy\n");
  await write(path.join(noInitDir, "raw", "001-agy.log"), agyNoInit);
  await write(path.join(noInitDir, "raw", "001-agy.log.answer"), "ok\n");
  await write(
    path.join(noInitDir, "state.json"),
    JSON.stringify({ status: "verified", last_rc: 0 }),
  );

  // 3) Active topic without init model falls back to config.agy_model.
  const runDir = path.join(peerHome, "topics", "agy-running");
  await write(path.join(runDir, "meta"), "agent=agy\ncwd=/work/agy\n");
  await write(path.join(runDir, "lock", "pid"), "7101\n");
  await write(
    path.join(runDir, "lock", "info"),
    "agent=agy\ncwd=/work/agy\noutput_mode=stream\n",
  );
  await write(path.join(runDir, "raw", "001-agy.log"), agyNoInit);
  await setMtime(path.join(runDir, "lock"), now - 5_000);

  // 4) Active topic with init model prefers init model over current config.
  const runInitDir = path.join(peerHome, "topics", "agy-running-init");
  await write(path.join(runInitDir, "meta"), "agent=agy\ncwd=/work/agy\n");
  await write(path.join(runInitDir, "lock", "pid"), "7102\n");
  await write(
    path.join(runInitDir, "lock", "info"),
    "agent=agy\ncwd=/work/agy\noutput_mode=stream\n",
  );
  await write(path.join(runInitDir, "raw", "001-agy.log"), agyInit);
  await setMtime(path.join(runInitDir, "lock"), now - 5_000);

  // 5) usage.jsonl model wins over init.model.
  const usageDir = path.join(peerHome, "topics", "agy-usage");
  await write(path.join(usageDir, "meta"), "agent=agy\ncwd=/work/agy\n");
  await write(path.join(usageDir, "raw", "001-agy.log"), agyInit);
  await write(
    path.join(usageDir, "usage.jsonl"),
    `${JSON.stringify({ turn: 1, model: "gemini-4-carbon-max", input_tokens: 1, output_tokens: 1 })}\n`,
  );

  // 6) state.json usage.model wins over init.model when usage.jsonl absent.
  const stateDir = path.join(peerHome, "topics", "agy-state-model");
  await write(path.join(stateDir, "meta"), "agent=agy\ncwd=/work/agy\n");
  await write(path.join(stateDir, "raw", "001-agy.log"), agyInit);
  await write(
    path.join(stateDir, "state.json"),
    JSON.stringify({ usage: { turns: 1, model: "gemini-helium-preview" } }),
  );

  // 7) Compressed historical round (.log.gz) also yields init.model.
  const gzDir = path.join(peerHome, "topics", "agy-gz");
  await write(path.join(gzDir, "meta"), "agent=agy\ncwd=/work/agy\n");
  await write(
    path.join(gzDir, "raw", "001-agy.log.gz"),
    zlib.gzipSync(Buffer.from(agyInit)),
  );
  await write(path.join(gzDir, "raw", "001-agy.log.answer"), "ok\n");
  await write(
    path.join(gzDir, "state.json"),
    JSON.stringify({ status: "verified", last_rc: 0 }),
  );

  const store = new PeerStore({
    peerHome,
    now: () => new Date(now),
    procInspector: inspectorFor({
      processes: {
        7101: runningProcess("bash /tmp/peer.sh ask agy-running --agent agy"),
        7102: runningProcess("bash /tmp/peer.sh ask agy-running-init --agent agy"),
      },
    }),
  });
  const overview = await store.getOverview();
  const byName = Object.fromEntries(
    overview.topics.map((topic) => [topic.name, topic]),
  );

  assert.equal(byName["agy-done"].model, "gemini-4-neon-high");
  assert.equal(byName["agy-no-init-done"].model, null);
  assert.equal(byName["agy-running"].status, "running");
  assert.equal(byName["agy-running"].model, "gemini-4-neon-high");
  assert.equal(byName["agy-running-init"].model, "gemini-4-neon-high");
  assert.equal(byName["agy-usage"].model, "gemini-4-carbon-max");
  assert.equal(byName["agy-state-model"].model, "gemini-helium-preview");
  assert.equal(byName["agy-gz"].model, "gemini-4-neon-high");
});

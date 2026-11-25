import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  UNKNOWN_REPO,
  applyAppend,
  applyLogMessage,
  applySnapshot,
  buildTopicForest,
  countForestNodes,
  createLogState,
  dedupeEvents,
  eventCategory,
  filterLogEvents,
  filterTopicForest,
  formatBytes,
  formatDuration,
  formatRelativeTime,
  formatTopicIdentity,
  getDefaultTab,
  getPlanTone,
  getRepoOptions,
  getTopicStats,
  matchesTopicFilters,
} from "../public/view-model.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function read(relativePath) {
  return readFileSync(path.join(projectRoot, relativePath), "utf8");
}

test("buildTopicForest merges parent links and parent branches without mutating input", () => {
  const topics = [
    { name: "main", status: "running", branches: ["branch-a", "branch-b"] },
    { name: "branch-a", status: "unmerged", parent: null },
    { name: "branch-b", status: "merged", parent: "main" },
    { name: "branch-a", status: "idle" },
  ];

  const forest = buildTopicForest(topics);
  assert.equal(forest.length, 1);
  assert.equal(forest[0].name, "main");
  assert.deepEqual(
    forest[0].children.map((node) => node.name).sort(),
    ["branch-a", "branch-b"],
  );
  assert.equal(countForestNodes(forest), 3);
  assert.equal(topics[0].children, undefined);
  assert.equal(topics[1].children, undefined);
});

test("buildTopicForest breaks cycles without dropping topics", () => {
  const forest = buildTopicForest([
    { name: "a", parent: "b" },
    { name: "b", parent: "a" },
  ]);

  assert.equal(forest.length, 1);
  assert.equal(forest[0].name, "a");
  assert.equal(forest[0].children[0].name, "b");
  assert.equal(countForestNodes(forest), 2);
});

test("filterTopicForest keeps ancestor context when only a child matches", () => {
  const forest = buildTopicForest([
    {
      name: "main",
      status: "idle",
      repoName: "peer-dashboard",
      branches: ["running-child", "idle-child"],
    },
    { name: "running-child", status: "running", repoName: "peer-dashboard" },
    { name: "idle-child", status: "idle", repoName: "peer-dashboard" },
  ]);

  const filtered = filterTopicForest(forest, { status: "running" });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].name, "main");
  assert.deepEqual(filtered[0].children.map((node) => node.name), ["running-child"]);
});

test("topic filters cover running, abnormal, fallback, query and unknown repo", () => {
  const running = {
    name: "codex-running",
    status: "stalled",
    agent: "codex",
    repoName: "yike",
    cwd: "/repos/yike",
    quotaFallbackCount: 2,
  };
  const unknown = {
    name: "qoder-shell",
    status: "deadlock",
    agent: null,
    repoName: null,
    quotaFallbackCount: 0,
  };

  assert.equal(matchesTopicFilters(running, { status: "running" }), true);
  assert.equal(matchesTopicFilters(running, { status: "abnormal" }), true);
  assert.equal(matchesTopicFilters(running, { status: "fallback" }), true);
  assert.equal(matchesTopicFilters(running, { query: "YIKE" }), true);
  assert.equal(matchesTopicFilters(running, { query: "codex" }), true);
  assert.equal(matchesTopicFilters(unknown, { repo: UNKNOWN_REPO }), true);
  assert.equal(matchesTopicFilters(unknown, { repo: "yike" }), false);
  assert.equal(matchesTopicFilters(unknown, { status: "unmerged" }), false);
});

test("getTopicStats and getRepoOptions tolerate null identity fields", () => {
  const topics = [
    { name: "a", status: "stalled", agent: "codex", repoName: "z", quotaFallbackCount: 1 },
    { name: "b", status: "deadlock", agent: null, repoName: null, quotaFallbackCount: 0 },
    { name: "c", status: "running", agent: "qoder", repoName: "a" },
    { name: "d", status: "merged", agent: "codex", repoName: "a" },
  ];
  const stats = getTopicStats(topics);

  assert.equal(stats.totalTopics, 4);
  assert.equal(stats.stalled, 1);
  assert.equal(stats.deadlocks, 1);
  assert.equal(stats.running, 1);
  assert.equal(stats.abnormal, 2);
  assert.equal(stats.quotaFallbackTopics, 1);
  assert.equal(stats.byAgent.codex, 2);
  assert.equal(stats.byAgent.qoder, 1);
  assert.deepEqual(getRepoOptions(topics), ["a", "z", UNKNOWN_REPO]);
});

test("formatTopicIdentity formats empty Turn-1 meta as explicit placeholders", () => {
  const identity = formatTopicIdentity({
    metaMissing: true,
    agent: null,
    session: null,
    cwd: undefined,
    created: "",
    repoName: null,
  });

  assert.deepEqual(identity, {
    agent: "agent 未记录",
    session: "未记录",
    cwd: "未记录",
    created: "未记录",
    repoName: "repo 未记录",
    metaHint: "meta 缺失 · 首轮可无",
  });
  assert.equal(formatTopicIdentity({ agent: "codex" }).metaHint, null);
});

test("duration, byte and relative-time formatting handle boundaries", () => {
  assert.equal(formatDuration(0), "0s");
  assert.equal(formatDuration(65), "1m 05s");
  assert.equal(formatDuration(3661), "1h 01m");
  assert.equal(formatDuration(90061), "1d 01h");
  assert.equal(formatDuration(null), "—");

  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1024), "1.0 KB");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(-1), "—");

  const now = Date.parse("2026-11-25T10:02:05.000Z");
  assert.equal(formatRelativeTime("2026-11-25T10:00:00.000Z", now), "2m 前");
  assert.equal(formatRelativeTime("not-a-date", now), "not-a-date");
  assert.equal(formatRelativeTime(null, now), "—");
});

test("getDefaultTab follows running, plan, children, transcript priority", () => {
  assert.equal(
    getDefaultTab(
      { status: "running", running: { children: [] } },
      { rounds: [{ logFile: "001-codex.log" }] },
    ),
    "live",
  );
  assert.equal(
    getDefaultTab(
      { status: "idle", hasPlan: true, running: { children: [{ pid: 1 }] } },
      { plan: { raw: "plan" } },
    ),
    "plan",
  );
  assert.equal(
    getDefaultTab(
      { status: "idle", running: { children: [{ pid: 1 }] } },
      { plan: null },
    ),
    "ops",
  );
  assert.equal(getDefaultTab({ status: "merged" }, {}), "transcript");
});

test("event categorisation and filtering distinguish tool calls and errors", () => {
  const events = [
    { seq: 1, kind: "thinking", title: "reason" },
    { seq: 2, kind: "tool_use", title: "exec" },
    { seq: 3, kind: "tool_result", title: "output" },
    { seq: 4, kind: "text", title: "answer" },
    { seq: 5, kind: "error", title: "failure" },
    { seq: 6, kind: "status", title: "state" },
  ];

  assert.equal(eventCategory("reasoning"), "thinking");
  assert.equal(eventCategory("tool_result"), "tool");
  assert.equal(eventCategory("agent_message"), "text");
  assert.equal(eventCategory("status"), "other");
  assert.deepEqual(
    filterLogEvents(events, "tool").map((event) => event.seq),
    [2, 3],
  );
  assert.deepEqual(
    filterLogEvents(events, "error").map((event) => event.seq),
    [5],
  );
  assert.equal(filterLogEvents(events, "all").length, events.length);
});

test("dedupeEvents uses event seq and ignores malformed entries", () => {
  const events = dedupeEvents([
    { seq: 1, kind: "text" },
    { seq: 1, kind: "text" },
    null,
    { seq: 2, kind: "error" },
  ]);
  assert.deepEqual(events.map((event) => event.seq), [1, 2]);
});

test("snapshot then append merges by byte cursor and deduplicates events", () => {
  const file = "002-codex.log";
  let log = applySnapshot(createLogState(file), {
    file,
    offset: 120,
    bytes: 120,
    events: [
      { seq: 1, kind: "thinking", title: "a" },
      { seq: 2, kind: "text", title: "b" },
    ],
    rawTail: '{"seq":1}\n',
  });

  assert.equal(log.offset, 120);
  assert.equal(log.rawText, '{"seq":1}\n');
  assert.equal(log.events.length, 2);

  log = applyAppend(log, {
    file,
    fromOffset: 120,
    nextOffset: 180,
    bytes: 180,
    events: [
      { seq: 2, kind: "text", title: "b" },
      { seq: 3, kind: "error", title: "c" },
    ],
    rawChunk: '{"seq":2}\n{"seq":3}\n',
    reset: false,
  });

  assert.equal(log.offset, 180);
  assert.equal(log.rawText, '{"seq":1}\n{"seq":2}\n{"seq":3}\n');
  assert.deepEqual(log.events.map((event) => event.seq), [1, 2, 3]);

  const duplicate = applyAppend(log, {
    file,
    fromOffset: 120,
    nextOffset: 180,
    events: [{ seq: 3 }],
    rawChunk: "duplicate",
  });
  assert.equal(duplicate, log);
});

test("append marks a byte-cursor gap for snapshot resync", () => {
  const file = "001-qoder.log";
  const initial = applySnapshot(createLogState(file), {
    file,
    offset: 50,
    events: [{ seq: 1, kind: "raw", title: "first" }],
    rawTail: "first",
  });
  const gap = applyAppend(initial, {
    file,
    fromOffset: 80,
    nextOffset: 100,
    events: [{ seq: 2, kind: "raw", title: "missed prefix" }],
    rawChunk: "tail",
  });

  assert.equal(gap.offset, 50);
  assert.equal(gap.sequenceGap, true);
  assert.deepEqual(gap.events, initial.events);
  assert.equal(gap.rawText, "first");
});

test("reset clears state and a following snapshot rebuilds from offset zero", () => {
  const file = "003-codex.log";
  const initial = applySnapshot(createLogState(file), {
    file,
    offset: 200,
    events: [{ seq: 9, kind: "text", title: "old" }],
    rawTail: "old",
  });
  const reset = applyLogMessage(initial, "reset", { file });

  assert.equal(reset.offset, 0);
  assert.deepEqual(reset.events, []);
  assert.equal(reset.rawText, "");
  assert.equal(reset.awaitingSnapshot, true);
  assert.equal(reset.sequenceGap, false);

  const rebuilt = applyLogMessage(reset, "snapshot", {
    file,
    offset: 10,
    events: [{ seq: 1, kind: "text", title: "new" }],
    rawTail: "new",
  });
  assert.equal(rebuilt.awaitingSnapshot, false);
  assert.equal(rebuilt.offset, 10);
  assert.equal(rebuilt.rawText, "new");
  assert.deepEqual(rebuilt.events.map((event) => event.seq), [1]);
});

test("append rejects a file rotation and plan status maps to visual tones", () => {
  const initial = applySnapshot(createLogState("001-codex.log"), {
    file: "001-codex.log",
    offset: 20,
    events: [],
    rawTail: "",
  });
  const rotated = applyAppend(initial, {
    file: "002-codex.log",
    fromOffset: 20,
    nextOffset: 30,
    events: [],
    rawChunk: "new",
  });
  assert.equal(rotated.sequenceGap, true);
  assert.equal(rotated.offset, 20);

  assert.equal(getPlanTone("完成"), "done");
  assert.equal(getPlanTone("进行中"), "active");
  assert.equal(getPlanTone("失败"), "failed");
  assert.equal(getPlanTone("待发"), "pending");
});

test("index.html has required semantic regions, IDs, local assets and no inline handlers", () => {
  const html = read("public/index.html");
  const requiredIds = [
    "connection-state",
    "concurrency",
    "locks",
    "alerts",
    "model-summary",
    "gc-button",
    "topic-search",
    "status-filters",
    "repo-filter",
    "topic-tree",
    "topic-header",
    "tabs",
    "tab-panel",
    "gc-dialog",
    "confirm-dialog",
  ];
  for (const id of requiredIds) assert.match(html, new RegExp(`id="${id}"`));

  assert.match(html, /<link rel="stylesheet" href="\.\/style\.css">/);
  assert.match(html, /<script type="module" src="\.\/app\.js"><\/script>/);
  assert.match(html, /http-equiv="Content-Security-Policy"/);
  assert.match(html, /connect-src 'self'/);
  assert.doesNotMatch(html, /\son[a-z]+=/i);
  assert.deepEqual(
    [...html.matchAll(/data-tab="([^"]+)"/g)].map((match) => match[1]),
    ["transcript", "live", "plan", "ops"],
  );
});

test("frontend sources use no external CDN or network asset dependency", () => {
  const sources = [
    read("public/index.html"),
    read("public/style.css"),
    read("public/app.js"),
    read("public/view-model.mjs"),
  ].join("\n");

  assert.doesNotMatch(sources, /https?:\/\//i);
  assert.doesNotMatch(sources, /\/\/(?:cdn|unpkg|jsdelivr)/i);
  assert.doesNotMatch(sources, /@import\s+url/i);
});

test("app wires guarded POSTs, overview SSE and log snapshot/reset events", () => {
  const app = read("public/app.js");
  assert.match(app, /import \{[\s\S]*\} from "\.\/view-model\.mjs";/);
  assert.match(app, /"X-Requested-With": HEADER_REQUEST/);
  assert.match(app, /const HEADER_REQUEST = "peer-dashboard";/);
  assert.match(app, /new EventSource\("\/api\/stream"\)/);
  assert.match(app, /source\.addEventListener\("snapshot"/);
  assert.match(app, /source\.addEventListener\("append"/);
  assert.match(app, /source\.addEventListener\("reset"/);
  assert.match(app, /\/api\/ops\/gc/);
  assert.match(app, /\/api\/ops\/stop-round/);
  assert.match(app, /\/api\/ops\/kill-child/);
  assert.match(app, /topicHeader\.addEventListener\("click"/);
  assert.match(app, /action\?\.dataset\.action === "stop-round"/);
});

test("stylesheet defines system light/dark themes, responsive layout and reduced motion", () => {
  const css = read("public/style.css");
  assert.match(css, /color-scheme:\s*light dark/);
  assert.match(css, /@media \(prefers-color-scheme: dark\)/);
  assert.match(css, /@media \(max-width: 760px\)/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /--font-mono:/);
  assert.match(css, /\.tab-panel\s*\{[\s\S]*overflow-y:\s*auto/);
  assert.match(css, /\.topic-row\.is-active/);
  assert.match(css, /\.event-row\.kind-error/);
});

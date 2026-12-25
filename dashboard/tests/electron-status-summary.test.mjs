import assert from "node:assert/strict";
import test from "node:test";

import {
  RECENT_FAILED_LIMIT,
  buildPeerMenuTemplate,
  collectTopicAlerts,
  diffNewTopicAlerts,
  summarizePeerOverview,
} from "../electron/status-summary.mjs";

const NOW = Date.parse("2026-12-03T12:00:00.000Z");

function activeOverview() {
  return {
    topics: [
      {
        name: "running-topic",
        agent: "codex",
        status: "running",
        running: { elapsedSec: 65 },
        updatedAt: "2026-12-03T11:59:00.000Z",
      },
      {
        name: "stalled-topic",
        agent: "qoder",
        status: "stalled",
        running: { elapsedSec: 420 },
        updatedAt: "2026-12-03T11:58:00.000Z",
      },
      {
        name: "deadlock-topic",
        agent: "dst",
        status: "deadlock",
        deadlock: { lockAgeSec: 80 },
        updatedAt: "2026-12-03T11:57:00.000Z",
      },
      {
        name: "failed-recent",
        agent: "pi",
        status: "failed",
        updatedAt: "2026-12-03T09:00:00.000Z",
      },
      {
        name: "failed-older",
        agent: "opencode",
        status: "failed",
        updatedAt: "2026-12-02T12:00:00.000Z",
      },
      {
        name: "merged-topic",
        agent: "codex",
        status: "merged",
        updatedAt: "2026-12-01T12:00:00.000Z",
      },
    ],
  };
}

test("active state excludes historical failures from title, tooltip and Dock badge", () => {
  const summary = summarizePeerOverview(activeOverview(), { now: NOW });

  assert.equal(summary.runningCount, 2);
  assert.equal(summary.activeAbnormalCount, 2);
  assert.equal(summary.failedCount, 2);
  assert.equal(summary.idle, false);
  assert.equal(summary.trayTitle, "2 运行中 · 2 告警");
  assert.equal(summary.tooltip, "Peer Dashboard · 2 运行中 · 2 告警");
  assert.equal(summary.dockBadge, "!1");
  assert.equal(summary.needsYouCount, 0);
  assert.equal(summary.deadlockCount, 1);
  assert.equal(summary.dockAlertCount, 1);
  assert.deepEqual(
    summary.activeTopics.map((topic) => topic.name),
    ["deadlock-topic", "stalled-topic", "running-topic"],
  );
  assert.deepEqual(
    summary.recentFailedTopics.map((topic) => topic.name),
    ["failed-recent", "failed-older"],
  );
  assert.equal(
    summary.activeTopics.find((topic) => topic.name === "running-topic").label,
    "codex · running-topic — 运行中 · 1m 05s",
  );
});

test("running-only and active-abnormal-only states use compact active labels", () => {
  const running = summarizePeerOverview(
    {
      topics: [
        {
          name: "solo",
          agent: "codex",
          status: "running",
          running: { elapsedSec: 5 },
        },
        { name: "old-failure", status: "failed" },
        { name: "merged", status: "merged" },
      ],
    },
    { now: NOW },
  );
  assert.equal(running.trayTitle, "1 运行中");
  assert.equal(running.dockBadge, "1");
  assert.equal(running.failedCount, 1);
  assert.deepEqual(running.activeTopics.map((topic) => topic.name), ["solo"]);

  const stalled = summarizePeerOverview(
    {
      topics: [
        {
          name: "stuck",
          status: "stalled",
          running: { elapsedSec: 360 },
        },
      ],
    },
    { now: NOW },
  );
  assert.equal(stalled.trayTitle, "1 运行中 · 1 告警");
  assert.equal(stalled.dockBadge, "!1");

  const deadlock = summarizePeerOverview(
    {
      topics: [
        {
          name: "locked",
          status: "deadlock",
          deadlock: { lockAgeSec: 90 },
        },
      ],
    },
    { now: NOW },
  );
  assert.equal(deadlock.trayTitle, "1 告警");
  assert.equal(deadlock.dockBadge, "!1");
});

test("historical failures alone leave tray and Dock idle", () => {
  const failed = summarizePeerOverview(
    {
      topics: [
        {
          name: "failed-a",
          status: "failed",
          updatedAt: "2026-12-03T10:00:00.000Z",
        },
        {
          name: "failed-b",
          status: "failed",
          updatedAt: "2026-12-02T10:00:00.000Z",
        },
        {
          name: "failed-c",
          status: "failed",
          updatedAt: "2026-12-01T10:00:00.000Z",
        },
        { name: "merged", status: "merged" },
      ],
    },
    { now: NOW },
  );

  assert.equal(failed.idle, true);
  assert.equal(failed.trayTitle, "");
  assert.equal(failed.tooltip, "Peer Dashboard · 空闲");
  assert.equal(failed.dockBadge, "");
  assert.equal(failed.menuSummary, "Peer Dashboard · 空闲");
  assert.equal(failed.activeTopics.length, 0);
  assert.equal(failed.failedCount, 3);
  assert.deepEqual(
    failed.recentFailedTopics.map((topic) => topic.name),
    ["failed-a", "failed-b", "failed-c"],
  );
});

test("tray menu shows active peers first and folds failures into a submenu", () => {
  const summary = summarizePeerOverview(activeOverview(), { now: NOW });
  const calls = [];
  const actions = {
    selectTopic: (name) => calls.push(`topic:${name}`),
    openDashboard: () => calls.push("open"),
    refresh: () => calls.push("refresh"),
    openBrowser: () => calls.push("browser"),
    quit: () => calls.push("quit"),
  };
  const template = buildPeerMenuTemplate(summary, actions);
  const labels = template.map((item) => item.label).filter(Boolean);

  assert.equal(labels[0], "Peer Dashboard · 2 运行中 · 2 告警");
  assert.ok(labels.includes("当前运行与告警"));
  assert.ok(labels.includes("最近失败（2）"));
  assert.ok(labels.includes("打开看板"));
  assert.ok(labels.includes("立即刷新"));
  assert.ok(labels.includes("在浏览器打开"));
  assert.ok(labels.includes("退出"));

  const failedMenu = template.find((item) => item.id === "recent-failed");
  assert.equal(failedMenu.submenu.length, 2);
  assert.deepEqual(
    failedMenu.submenu.map((item) => item.label),
    [
      "pi · failed-recent — 失败 · 3h 前",
      "opencode · failed-older — 失败 · 1d 前",
    ],
  );

  template.find((item) => item.label?.includes("running-topic")).click();
  failedMenu.submenu.find((item) => item.label?.includes("failed-recent")).click();
  for (const id of ["open-dashboard", "refresh-now", "open-browser", "quit"]) {
    template.find((item) => item.id === id).click();
  }
  assert.deepEqual(calls, [
    "topic:running-topic",
    "topic:failed-recent",
    "open",
    "refresh",
    "browser",
    "quit",
  ]);
});

test("recent failure submenu is capped and shows an overflow hint", () => {
  const topics = Array.from({ length: 20 }, (_, index) => ({
    name: `failed-${String(index).padStart(2, "0")}`,
    agent: "codex",
    status: "failed",
    updatedAt: new Date(NOW - index * 60_000).toISOString(),
  }));
  const summary = summarizePeerOverview({ topics }, { now: NOW });

  assert.equal(summary.idle, true);
  assert.equal(summary.failedCount, 20);
  assert.equal(summary.recentFailedTopics.length, RECENT_FAILED_LIMIT);
  assert.equal(summary.failedOverflowCount, 5);
  assert.equal(summary.recentFailedTopics[0].name, "failed-00");
  assert.equal(summary.recentFailedTopics.at(-1).name, "failed-14");

  const template = buildPeerMenuTemplate(summary);
  const failedMenu = template.find((item) => item.id === "recent-failed");
  assert.equal(failedMenu.label, "最近失败（20）");
  assert.equal(failedMenu.submenu.length, RECENT_FAILED_LIMIT + 1);
  assert.deepEqual(failedMenu.submenu.at(-1), {
    id: "failed-overflow",
    label: "其余 5 条请在看板查看",
    enabled: false,
  });
});

test("needs_you and deadlock counts drive the Dock badge and deduped native alert keys", () => {
  const overview = {
    topics: [
      {
        name: "waiting-on-user",
        agent: "claude",
        status: "failed",
        peerState: "needs_you",
        updatedAt: "2026-12-03T11:59:00.000Z",
      },
      {
        name: "locked-topic",
        agent: "codex",
        status: "deadlock",
        deadlock: { lockAgeSec: 95 },
        updatedAt: "2026-12-03T11:58:00.000Z",
      },
      {
        name: "merged-stale",
        agent: "codex",
        status: "merged",
        peerState: "needs_you",
        updatedAt: "2026-12-03T10:00:00.000Z",
      },
      {
        name: "running-topic",
        agent: "qoder",
        status: "running",
        running: { elapsedSec: 12 },
        updatedAt: "2026-12-03T11:57:00.000Z",
      },
    ],
  };
  const summary = summarizePeerOverview(overview, { now: NOW });

  assert.equal(summary.needsYouCount, 1);
  assert.equal(summary.deadlockCount, 1);
  assert.equal(summary.dockAlertCount, 2);
  assert.equal(summary.dockBadge, "!2");
  assert.equal(summary.failedCount, 0);
  assert.deepEqual(
    summary.activeTopics.map((topic) => [topic.name, topic.status]),
    [
      ["locked-topic", "deadlock"],
      ["waiting-on-user", "needs_you"],
      ["running-topic", "running"],
    ],
  );
  assert.equal(
    summary.activeTopics.find((topic) => topic.name === "waiting-on-user").label,
    "claude · waiting-on-user — 待介入 · —",
  );
  assert.deepEqual(
    summary.topicAlerts.map((alert) => alert.key),
    ["waiting-on-user:needs_you", "locked-topic:deadlock"],
  );
  assert.equal(summary.topicAlerts[0].state, "needs_you");
  assert.match(summary.topicAlerts[1].body, /1m 35s|95s/);

  const alerts = collectTopicAlerts(overview);
  const previous = new Set(["waiting-on-user:needs_you"]);
  const fresh = diffNewTopicAlerts(previous, alerts);
  assert.deepEqual(fresh.map((alert) => alert.key), ["locked-topic:deadlock"]);
  // Stable state set produces zero fresh alerts on subsequent refreshes
  const allKeys = new Set(alerts.map((alert) => alert.key));
  assert.deepEqual(diffNewTopicAlerts(allKeys, alerts), []);
});

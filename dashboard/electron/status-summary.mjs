// [INPUT]: 依赖 ../src/formatters.mjs 的时长与相对时间格式化器
// [OUTPUT]: 导出 summarizePeerOverview、collectTopicAlerts、diffNewTopicAlerts 与 buildPeerMenuTemplate，计算 needs_you/deadlock 提醒计数并生成 macOS 托盘菜单模板
// [POS]: dashboard/electron 的托盘与 Dock 状态派生纯函数层，区分活跃异常、待介入提醒与历史失败
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import {
  formatDuration,
  formatRelativeTime,
} from "../src/formatters.mjs";

export const RUNNING_STATUSES = Object.freeze(["running", "stalled"]);
export const ACTIVE_ABNORMAL_STATUSES = Object.freeze(["deadlock", "stalled"]);
export const RECENT_FAILED_LIMIT = 15;

const STATUS_LABELS = Object.freeze({
  running: "运行中",
  stalled: "卡住",
  deadlock: "死锁",
  needs_you: "待介入",
  failed: "失败",
});

const STATUS_ORDER = Object.freeze({
  deadlock: 0,
  stalled: 1,
  needs_you: 2,
  running: 3,
});

function asTopics(overview) {
  return Array.isArray(overview?.topics)
    ? overview.topics.filter((topic) => topic && typeof topic.name === "string")
    : [];
}

function isNeedsYouTopic(topic) {
  return topic?.peerState === "needs_you" && topic.status !== "merged";
}

function displayStatus(topic) {
  const raw = String(topic.status || "idle");
  if (raw === "deadlock" || raw === "stalled" || raw === "running" || raw === "merged") {
    return raw;
  }
  return isNeedsYouTopic(topic) ? "needs_you" : raw;
}

function elapsedFor(topic) {
  const value = topic?.running?.elapsedSec ?? topic?.deadlock?.lockAgeSec;
  return Number.isFinite(Number(value)) && Number(value) >= 0
    ? Math.floor(Number(value))
    : null;
}

function menuTopic(topic, now) {
  const status = displayStatus(topic);
  const statusLabel = STATUS_LABELS[status] || status;
  const agent = String(topic.agent || "peer").trim() || "peer";
  const elapsedSec = elapsedFor(topic);
  const elapsedLabel = formatDuration(elapsedSec);
  const updatedLabel =
    status === "failed" ? formatRelativeTime(topic.updatedAt, now) : null;
  return {
    name: topic.name,
    agent,
    status,
    statusLabel,
    elapsedSec,
    elapsedLabel,
    updatedLabel,
    label:
      status === "failed"
        ? `${agent} · ${topic.name} — 失败 · ${updatedLabel}`
        : `${agent} · ${topic.name} — ${statusLabel} · ${elapsedLabel}`,
  };
}

function updatedAtMs(topic) {
  const timestamp = Date.parse(topic.updatedAt || "");
  return Number.isFinite(timestamp) ? timestamp : Number.NEGATIVE_INFINITY;
}

export function collectTopicAlerts(overview = {}) {
  const alerts = [];
  for (const topic of asTopics(overview)) {
    const agent = String(topic.agent || "peer").trim() || "peer";
    if (isNeedsYouTopic(topic)) {
      alerts.push({
        key: `${topic.name}:needs_you`,
        topic: topic.name,
        state: "needs_you",
        title: `需要你介入 · ${topic.name}`,
        body: `${agent} 在话题 ${topic.name} 等待你的下一步指令`,
      });
    }
    if (topic.status === "deadlock") {
      const ageLabel = formatDuration(topic.deadlock?.lockAgeSec);
      alerts.push({
        key: `${topic.name}:deadlock`,
        topic: topic.name,
        state: "deadlock",
        title: `死锁告警 · ${topic.name}`,
        body: `${agent} 的话题 ${topic.name} 残留锁已持续 ${ageLabel}`,
      });
    }
  }
  return alerts;
}

export function diffNewTopicAlerts(previousKeys, alerts = []) {
  const previous =
    previousKeys instanceof Set
      ? previousKeys
      : new Set(Array.isArray(previousKeys) ? previousKeys : []);
  return (Array.isArray(alerts) ? alerts : []).filter(
    (alert) => alert?.key && !previous.has(alert.key),
  );
}

export function summarizePeerOverview(overview = {}, options = {}) {
  const now = Number(options.now ?? Date.now());
  const topics = asTopics(overview);
  const runningTopics = topics.filter((topic) =>
    RUNNING_STATUSES.includes(topic.status),
  );
  const activeAbnormalTopics = topics.filter(
    (topic) =>
      ACTIVE_ABNORMAL_STATUSES.includes(topic.status) || isNeedsYouTopic(topic),
  );
  const activeTopics = topics
    .filter(
      (topic) =>
        RUNNING_STATUSES.includes(topic.status) ||
        ACTIVE_ABNORMAL_STATUSES.includes(topic.status) ||
        isNeedsYouTopic(topic),
    )
    .map((topic) => menuTopic(topic, now))
    .sort((left, right) => {
      const byStatus =
        (STATUS_ORDER[left.status] ?? 99) - (STATUS_ORDER[right.status] ?? 99);
      return byStatus || left.name.localeCompare(right.name);
    });
  const failedTopics = topics
    .filter((topic) => topic.status === "failed" && !isNeedsYouTopic(topic))
    .sort((left, right) => {
      const byUpdated = updatedAtMs(right) - updatedAtMs(left);
      return byUpdated || left.name.localeCompare(right.name);
    });
  const recentFailedTopics = failedTopics
    .slice(0, RECENT_FAILED_LIMIT)
    .map((topic) => menuTopic(topic, now));

  const needsYouCount = topics.filter(isNeedsYouTopic).length;
  const deadlockCount = topics.filter(
    (topic) => topic.status === "deadlock",
  ).length;
  const dockAlertCount = needsYouCount + deadlockCount;
  const counts = {
    running: topics.filter((topic) => topic.status === "running").length,
    stalled: topics.filter((topic) => topic.status === "stalled").length,
    deadlock: deadlockCount,
    needsYou: needsYouCount,
    failed: failedTopics.length,
    activeAbnormal: activeAbnormalTopics.length,
  };
  const runningCount = runningTopics.length;
  const activeAbnormalCount = activeAbnormalTopics.length;
  const idle = runningCount === 0 && activeAbnormalCount === 0;
  const pieces = [];
  if (runningCount > 0) pieces.push(`${runningCount} 运行中`);
  if (activeAbnormalCount > 0) pieces.push(`${activeAbnormalCount} 告警`);
  const stateLabel = pieces.length ? pieces.join(" · ") : "空闲";
  const dockBadge =
    dockAlertCount > 0
      ? `!${dockAlertCount}`
      : activeAbnormalCount > 0
        ? `!${activeAbnormalCount}`
        : runningCount > 0
          ? String(runningCount)
          : "";

  return {
    counts,
    runningCount,
    needsYouCount,
    deadlockCount,
    dockAlertCount,
    activeAbnormalCount,
    abnormalCount: activeAbnormalCount,
    failedCount: failedTopics.length,
    idle,
    trayTitle: idle ? "" : stateLabel,
    tooltip: `Peer Dashboard · ${stateLabel}`,
    dockBadge,
    menuSummary: `Peer Dashboard · ${stateLabel}`,
    activeTopics,
    menuTopics: activeTopics,
    topicAlerts: collectTopicAlerts(overview),
    recentFailedTopics,
    failedOverflowCount: Math.max(0, failedTopics.length - recentFailedTopics.length),
  };
}

export function buildPeerMenuTemplate(summary, actions = {}) {
  const activeTopics = Array.isArray(summary.activeTopics)
    ? summary.activeTopics
    : Array.isArray(summary.menuTopics)
      ? summary.menuTopics
      : [];
  const template = [
    {
      id: "peer-summary",
      label: summary.menuSummary,
      enabled: false,
    },
    { type: "separator" },
  ];

  if (activeTopics.length) {
    template.push({
      id: "current-peers",
      label: "当前运行与告警",
      enabled: false,
    });
    for (const topic of activeTopics) {
      template.push({
        label: topic.label,
        click: () => actions.selectTopic?.(topic.name),
      });
    }
  } else {
    template.push({
      id: "no-active-peers",
      label: "当前没有运行中或告警 peer",
      enabled: false,
    });
  }

  if (summary.failedCount > 0) {
    const submenu = [
      ...(summary.recentFailedTopics || []).map((topic) => ({
        label: topic.label,
        click: () => actions.selectTopic?.(topic.name),
      })),
    ];
    if (summary.failedOverflowCount > 0) {
      submenu.push({
        id: "failed-overflow",
        label: `其余 ${summary.failedOverflowCount} 条请在看板查看`,
        enabled: false,
      });
    }
    template.push({
      id: "recent-failed",
      label: `最近失败（${summary.failedCount}）`,
      submenu,
    });
  }

  template.push(
    { type: "separator" },
    {
      id: "open-dashboard",
      label: "打开看板",
      click: () => actions.openDashboard?.(),
    },
    {
      id: "refresh-now",
      label: "立即刷新",
      click: () => actions.refresh?.(),
    },
    {
      id: "open-browser",
      label: "在浏览器打开",
      click: () => actions.openBrowser?.(),
    },
    { type: "separator" },
    {
      id: "quit",
      label: "退出",
      click: () => actions.quit?.(),
    },
  );

  return template;
}

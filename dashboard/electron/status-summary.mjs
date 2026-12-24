// [INPUT]: 依赖 ../src/formatters.mjs 的时长与相对时间格式化器
// [OUTPUT]: 导出 summarizePeerOverview 与 buildPeerMenuTemplate，计算活跃/异常计数并生成 macOS 托盘菜单模板
// [POS]: dashboard/electron 的托盘与 Dock 状态派生纯函数层，区分活跃异常与历史失败以免误报打扰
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
  failed: "失败",
});

const STATUS_ORDER = Object.freeze({
  deadlock: 0,
  stalled: 1,
  running: 2,
});

function asTopics(overview) {
  return Array.isArray(overview?.topics)
    ? overview.topics.filter((topic) => topic && typeof topic.name === "string")
    : [];
}

function elapsedFor(topic) {
  const value = topic?.running?.elapsedSec ?? topic?.deadlock?.lockAgeSec;
  return Number.isFinite(Number(value)) && Number(value) >= 0
    ? Math.floor(Number(value))
    : null;
}

function menuTopic(topic, now) {
  const status = String(topic.status || "idle");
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

export function summarizePeerOverview(overview = {}, options = {}) {
  const now = Number(options.now ?? Date.now());
  const topics = asTopics(overview);
  const runningTopics = topics.filter((topic) =>
    RUNNING_STATUSES.includes(topic.status),
  );
  const activeAbnormalTopics = topics.filter((topic) =>
    ACTIVE_ABNORMAL_STATUSES.includes(topic.status),
  );
  const activeTopics = topics
    .filter(
      (topic) =>
        RUNNING_STATUSES.includes(topic.status) ||
        ACTIVE_ABNORMAL_STATUSES.includes(topic.status),
    )
    .map((topic) => menuTopic(topic, now))
    .sort((left, right) => {
      const byStatus =
        (STATUS_ORDER[left.status] ?? 99) - (STATUS_ORDER[right.status] ?? 99);
      return byStatus || left.name.localeCompare(right.name);
    });
  const failedTopics = topics
    .filter((topic) => topic.status === "failed")
    .sort((left, right) => {
      const byUpdated = updatedAtMs(right) - updatedAtMs(left);
      return byUpdated || left.name.localeCompare(right.name);
    });
  const recentFailedTopics = failedTopics
    .slice(0, RECENT_FAILED_LIMIT)
    .map((topic) => menuTopic(topic, now));

  const counts = {
    running: topics.filter((topic) => topic.status === "running").length,
    stalled: topics.filter((topic) => topic.status === "stalled").length,
    deadlock: topics.filter((topic) => topic.status === "deadlock").length,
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

  return {
    counts,
    runningCount,
    activeAbnormalCount,
    abnormalCount: activeAbnormalCount,
    failedCount: failedTopics.length,
    idle,
    trayTitle: idle ? "" : stateLabel,
    tooltip: `Peer Dashboard · ${stateLabel}`,
    dockBadge: idle
      ? ""
      : activeAbnormalCount > 0
        ? `!${activeAbnormalCount}`
        : String(runningCount),
    menuSummary: `Peer Dashboard · ${stateLabel}`,
    activeTopics,
    menuTopics: activeTopics,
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

// [INPUT]: 依赖 ./format、./hierarchy 与 ../types 的话题/黑板/事件模型
// [OUTPUT]: 导出 buildFamilyLiveProgress（主 Agent 全局实时进展汇总，按 CST 感知时间解析排序）与 buildSingleTopicLiveProgress（单节点最新进展提炼）
// [POS]: dashboard/web/src/lib 的 Live 标签态势感知计算核心，将分散的轮次、分支、任务池与黑板信号浓缩为可读进展
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import type { LatestEventMap } from "../hooks/use-latest-events";
import type {
  BoardEntry,
  BoardTask,
  RawEvent,
  TopicStatus,
  TopicSummary,
  Turn,
} from "../types";
import { eventCategory, formatDuration, parsePeerTimestampMs } from "./format";
import { buildTopicHierarchy } from "./hierarchy";

export type ProgressTone = "green" | "blue" | "amber" | "red" | "neutral";

export interface LiveEventSnippet {
  badge: string;
  summary: string;
  kind: string;
  tone: ProgressTone;
  seq: number | null;
}

export interface SingleLiveProgress {
  headline: string;
  phaseLabel: string | null;
  liveAction: LiveEventSnippet | null;
  lastOutput: string | null;
  elapsedSec: number | null;
  waitingResources: string[];
  isActive: boolean;
}

export interface FamilyProgressNode {
  topic: TopicSummary;
  depth: number;
  parentName: string;
  liveAction: LiveEventSnippet | null;
  progressText: string;
  elapsedSec: number | null;
  isActive: boolean;
  isAttention: boolean;
  isDone: boolean;
}

export interface FamilyTaskItem {
  task: BoardTask;
  blockedBy: number[];
}

export interface FamilyTasksSummary {
  total: number;
  proved: number;
  claimed: number;
  openReady: number;
  blocked: number;
  refuted: number;
  items: FamilyTaskItem[];
}

export interface FamilyLiveProgress {
  rootName: string;
  descendants: FamilyProgressNode[];
  counts: {
    total: number;
    running: number;
    stalled: number;
    deadlock: number;
    failed: number;
    timedOut: number;
    interrupted: number;
    unmerged: number;
    done: number;
    active: number;
    attention: number;
  };
  effectiveStatus: TopicStatus;
  hasActiveDescendants: boolean;
  completionPct: number;
  headline: string;
  tasksSummary: FamilyTasksSummary | null;
  recentBoard: BoardEntry[];
}

const ACTIVE_STATUSES = new Set<TopicStatus>(["running", "stalled", "deadlock"]);
const ATTENTION_STATUSES = new Set<TopicStatus>(["deadlock", "stalled", "failed"]);
const DONE_STATUSES = new Set<TopicStatus>(["merged", "idle", "unmerged"]);

const PHASE_LABELS: Record<string, string> = {
  queue_resources: "等待独占资源",
  starting: "启动中",
  running: "执行中",
  timeout_tracking: "超时续追中",
  finalizing: "收尾中",
};

const NODE_PRIORITY: Record<TopicStatus, number> = {
  deadlock: 0,
  stalled: 1,
  running: 2,
  failed: 3,
  unmerged: 4,
  merged: 5,
  idle: 6,
};

function cleanLine(raw: string | null | undefined, maxLen = 140): string {
  if (!raw) return "";
  const lines = String(raw)
    .split(/\r?\n/)
    .map((line) =>
      line
        .trim()
        .replace(/^```[\w-]*$/, "")
        .replace(/^#{1,6}\s+/, "")
        .replace(/^[-*•]\s+/, "")
        .replace(/\*\*(.+?)\*\*/g, "$1")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter((line) => line.length > 0 && !/^[{}\[\],":]+$/.test(line));
  const picked = lines[0] || "";
  if (picked.length <= maxLen) return picked;
  return `${picked.slice(0, maxLen - 1).trimEnd()}…`;
}

function summarizeToolInput(detail: string | undefined): string {
  if (!detail) return "";
  const trimmed = detail.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      for (const key of [
        "command",
        "cmd",
        "description",
        "pattern",
        "query",
        "file_path",
        "path",
        "url",
        "prompt",
      ]) {
        const val = parsed[key];
        if (typeof val === "string" && val.trim()) {
          return cleanLine(val, 120);
        }
      }
    } catch {
      // Fall through to plain line extraction
    }
  }
  return cleanLine(detail, 120);
}

export function formatRawEventProgress(
  event: RawEvent | null | undefined,
): LiveEventSnippet | null {
  if (!event) return null;
  const category = eventCategory(event.kind);
  const title = cleanLine(event.title, 60);
  const seq = typeof event.seq === "number" ? event.seq : null;

  if (category === "error") {
    return {
      badge: title || "错误",
      summary: cleanLine(event.detail, 140) || title || "执行出现错误",
      kind: event.kind,
      tone: "red",
      seq,
    };
  }
  if (category === "tool") {
    const isResult = event.kind.toLowerCase().includes("result");
    const badge = title || (isResult ? "tool result" : "tool");
    const detailText = isResult
      ? cleanLine(event.detail, 140)
      : summarizeToolInput(event.detail);
    return {
      badge,
      summary: detailText || (isResult ? "工具返回结果" : `调用 ${badge}`),
      kind: event.kind,
      tone: isResult ? "neutral" : "amber",
      seq,
    };
  }
  if (category === "thinking") {
    return {
      badge: "thinking",
      summary: cleanLine(event.detail, 140) || title || "推理分析中…",
      kind: event.kind,
      tone: "blue",
      seq,
    };
  }
  if (category === "text") {
    return {
      badge: "输出",
      summary: cleanLine(event.detail || event.title, 140) || "生成输出中…",
      kind: event.kind,
      tone: "green",
      seq,
    };
  }
  return {
    badge: title || event.kind || "event",
    summary: cleanLine(event.detail, 140) || title || "状态更新",
    kind: event.kind,
    tone: "neutral",
    seq,
  };
}

function pickMostInformativeEvent(
  logEvents: readonly RawEvent[],
  fallbackEvent?: RawEvent | null,
): { latest: RawEvent | null; latestText: RawEvent | null } {
  let latest: RawEvent | null = null;
  let latestText: RawEvent | null = null;

  for (let i = logEvents.length - 1; i >= 0; i -= 1) {
    const ev = logEvents[i];
    if (!ev) continue;
    const cat = eventCategory(ev.kind);
    if (!latestText && cat === "text" && cleanLine(ev.detail || ev.title)) {
      latestText = ev;
    }
    if (!latest) {
      // Prefer substantive events over bare usage counters when scanning from tail
      const isNoiseUsage =
        cat === "other" &&
        ev.kind === "usage" &&
        i > 0 &&
        logEvents.length - i <= 3;
      if (!isNoiseUsage) {
        latest = ev;
      }
    }
    if (latest && latestText) break;
  }

  if (!latest) {
    latest = logEvents.at(-1) || fallbackEvent || null;
  }
  return { latest, latestText };
}

function latestAssistantTurnSummary(turns: readonly Turn[]): string | null {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i];
    if (!turn) continue;
    const who = (turn.who || "").toLowerCase();
    if (who !== "user" && who !== "prompt" && who !== "human") {
      const text = cleanLine(turn.body, 150);
      if (text) return text;
    }
  }
  const last = turns.at(-1);
  return last ? cleanLine(last.body, 150) || null : null;
}

export function buildSingleTopicLiveProgress(
  topic: TopicSummary,
  options: {
    latestEvent?: RawEvent | null;
    logEvents?: readonly RawEvent[];
    turns?: readonly Turn[];
  } = {},
): SingleLiveProgress {
  const logEvents = options.logEvents || [];
  const turns = options.turns || [];
  const { latest, latestText } = pickMostInformativeEvent(
    logEvents,
    options.latestEvent,
  );
  const liveAction = formatRawEventProgress(latest);
  const phaseKey = topic.running?.phase || "";
  const phaseLabel = phaseKey ? PHASE_LABELS[phaseKey] || phaseKey : null;
  const elapsedSec = topic.running?.elapsedSec ?? null;
  const waitingResources = topic.running?.uses || [];
  const isActive = ACTIVE_STATUSES.has(topic.status);

  const rawTextOutput =
    (latestText && cleanLine(latestText.detail || latestText.title, 150)) ||
    latestAssistantTurnSummary(turns) ||
    null;

  let headline = "";
  if (topic.status === "deadlock") {
    const age = topic.deadlock
      ? formatDuration(topic.deadlock.lockAgeSec)
      : "未知时长";
    headline = topic.deadlock?.pid
      ? `检测到残留锁（PID ${topic.deadlock.pid}，已存在 ${age}），需清理锁后继续`
      : `检测到残留锁（已存在 ${age}），需清理锁后继续`;
  } else if (topic.status === "stalled") {
    const idleAge = topic.running
      ? formatDuration(topic.running.lastLogAgeSec)
      : "较长时间";
    headline = liveAction
      ? `日志已停滞 ${idleAge} · 最后活动：${liveAction.badge} — ${liveAction.summary}`
      : `日志已停滞 ${idleAge}，等待进程响应或人工介入`;
  } else if (topic.status === "running") {
    if (phaseKey === "queue_resources" && waitingResources.length > 0) {
      headline = `排队等待独占资源：${waitingResources.join(", ")}`;
    } else if (liveAction) {
      headline =
        liveAction.summary && liveAction.summary !== liveAction.badge
          ? `${liveAction.badge} · ${liveAction.summary}`
          : liveAction.badge;
    } else if (phaseLabel) {
      headline = `${phaseLabel}${elapsedSec != null ? `（已运行 ${formatDuration(elapsedSec)}）` : ""}`;
    } else {
      headline =
        cleanLine(topic.displaySummary || topic.summary || topic.goal, 140) ||
        "正在执行当前轮次…";
    }
  } else {
    headline =
      cleanLine(topic.displaySummary || topic.summary, 150) ||
      rawTextOutput ||
      (liveAction ? `${liveAction.badge} · ${liveAction.summary}` : "") ||
      cleanLine(topic.goal, 140) ||
      "当前暂无进展记录";
  }

  const lastOutput =
    rawTextOutput && rawTextOutput !== headline ? rawTextOutput : null;

  return {
    headline,
    phaseLabel,
    liveAction,
    lastOutput,
    elapsedSec,
    waitingResources,
    isActive,
  };
}

function timestampMs(value: string | null | undefined): number {
  const parsed = parsePeerTimestampMs(value);
  return parsed === null ? Number.NEGATIVE_INFINITY : parsed;
}

function buildTasksSummary(
  tasks: readonly BoardTask[] | undefined,
): FamilyTasksSummary | null {
  if (!tasks || tasks.length === 0) return null;
  const byId = new Map<number, BoardTask>();
  for (const t of tasks) byId.set(t.id, t);

  let proved = 0;
  let claimed = 0;
  let openReady = 0;
  let blocked = 0;
  let refuted = 0;

  const items: FamilyTaskItem[] = [];
  for (const task of tasks) {
    const deps = task.dependsOn || [];
    const blockedBy =
      task.status === "open"
        ? deps.filter((depId) => byId.get(depId)?.status !== "proved")
        : [];
    if (task.status === "proved") proved += 1;
    else if (task.status === "claimed") claimed += 1;
    else if (task.status === "refuted") refuted += 1;
    else if (task.status === "open") {
      if (blockedBy.length > 0) blocked += 1;
      else openReady += 1;
    }
    items.push({ task, blockedBy });
  }

  const orderRank = (item: FamilyTaskItem) => {
    if (item.task.status === "refuted") return 0;
    if (item.task.status === "claimed") return 1;
    if (item.task.status === "open" && item.blockedBy.length === 0) return 2;
    if (item.task.status === "open") return 3;
    if (item.task.status === "proved") return 4;
    return 5;
  };
  items.sort((a, b) => orderRank(a) - orderRank(b) || a.task.id - b.task.id);

  return {
    total: tasks.length,
    proved,
    claimed,
    openReady,
    blocked,
    refuted,
    items,
  };
}

export function buildFamilyLiveProgress(
  topic: TopicSummary,
  topics: TopicSummary[],
  latestEvents: LatestEventMap = {},
  boardTasks?: BoardTask[],
  boardEntries?: BoardEntry[],
): FamilyLiveProgress | null {
  const hierarchy = buildTopicHierarchy(topics);
  const directChildren = hierarchy.childrenOf.get(topic.name) || [];
  if (directChildren.length === 0) return null;

  // Walk the entire subtree rooted at `topic.name` (supports depth 1..3+ nested branches)
  const visited = new Set<string>([topic.name]);
  const collected: { item: TopicSummary; depth: number; parentName: string }[] = [];
  const queue: { name: string; depth: number }[] = [{ name: topic.name, depth: 0 }];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const kids = hierarchy.childrenOf.get(current.name) || [];
    for (const kid of kids) {
      if (visited.has(kid.name)) continue;
      visited.add(kid.name);
      collected.push({
        item: kid,
        depth: current.depth + 1,
        parentName: current.name,
      });
      queue.push({ name: kid.name, depth: current.depth + 1 });
    }
  }

  if (collected.length === 0) return null;

  collected.sort((left, right) => {
    const byStatus =
      NODE_PRIORITY[left.item.status] - NODE_PRIORITY[right.item.status];
    if (byStatus !== 0) return byStatus;
    if (left.depth !== right.depth) return left.depth - right.depth;
    const diff = timestampMs(right.item.updatedAt) - timestampMs(left.item.updatedAt);
    if (Number.isFinite(diff) && diff !== 0) return diff;
    return left.item.name.localeCompare(right.item.name);
  });

  const counts = {
    total: collected.length,
    running: 0,
    stalled: 0,
    deadlock: 0,
    failed: 0,
    timedOut: 0,
    interrupted: 0,
    unmerged: 0,
    done: 0,
    active: 0,
    attention: 0,
  };

  const descendants: FamilyProgressNode[] = collected.map(
    ({ item, depth, parentName }) => {
      if (item.status === "running") counts.running += 1;
      if (item.status === "stalled") counts.stalled += 1;
      if (item.status === "deadlock") counts.deadlock += 1;
      if (item.status === "failed") {
        if (item.failureReason === "timeout") counts.timedOut += 1;
        else if (item.failureReason === "interrupted") counts.interrupted += 1;
        else counts.failed += 1;
      }
      if (item.status === "unmerged") counts.unmerged += 1;

      const isActive = ACTIVE_STATUSES.has(item.status);
      const isAttention =
        item.status === "deadlock" ||
        item.status === "stalled" ||
        (item.status === "failed" &&
          item.failureReason !== "timeout" &&
          item.failureReason !== "interrupted");
      const isDone = DONE_STATUSES.has(item.status);
      if (isActive) counts.active += 1;
      if (isAttention) counts.attention += 1;
      if (isDone) counts.done += 1;

      const liveAction = formatRawEventProgress(latestEvents[item.name] || null);
      let progressText = "";
      if (item.status === "running" || item.status === "stalled") {
        if (liveAction) {
          progressText =
            liveAction.summary && liveAction.summary !== liveAction.badge
              ? `${liveAction.badge} · ${liveAction.summary}`
              : liveAction.badge;
        } else if (item.running?.phase) {
          progressText = PHASE_LABELS[item.running.phase] || item.running.phase;
        } else {
          progressText = cleanLine(item.displaySummary || item.goal, 110) || "执行中…";
        }
      } else if (item.status === "deadlock") {
        progressText = item.deadlock
          ? `残留锁（已存在 ${formatDuration(item.deadlock.lockAgeSec)}）`
          : "残留锁";
      } else {
        const defaultEndLabel =
          item.status === "failed"
            ? item.failureReason === "timeout"
              ? "已超时中断"
              : item.failureReason === "interrupted"
                ? "已中断"
                : item.failureReason === "quota"
                  ? "额度限流"
                  : "执行失败"
            : "已结束";
        progressText =
          cleanLine(item.displaySummary || item.summary || item.goal, 120) ||
          defaultEndLabel;
      }

      return {
        topic: item,
        depth,
        parentName,
        liveAction,
        progressText,
        elapsedSec: item.running?.elapsedSec ?? null,
        isActive,
        isAttention,
        isDone,
      };
    },
  );

  let effectiveStatus: TopicStatus = topic.status;
  if (topic.status === "deadlock" || counts.deadlock > 0) {
    effectiveStatus = "deadlock";
  } else if (topic.status === "stalled" || counts.stalled > 0) {
    effectiveStatus = "stalled";
  } else if (topic.status === "running" || counts.running > 0) {
    effectiveStatus = "running";
  } else if (topic.status === "unmerged" || counts.unmerged > 0) {
    effectiveStatus = "unmerged";
  } else if (
    topic.status === "failed" ||
    (topic.turns === 0 && counts.failed === counts.total)
  ) {
    effectiveStatus = "failed";
  }

  const hasActiveDescendants =
    counts.running > 0 || counts.stalled > 0 || counts.deadlock > 0;

  const tasksSummary = buildTasksSummary(boardTasks);
  const completionPct = tasksSummary
    ? Math.round((tasksSummary.proved / Math.max(1, tasksSummary.total)) * 100)
    : Math.round((counts.done / Math.max(1, counts.total)) * 100);

  // Build concise human-readable global headline
  const parts: string[] = [];
  if (counts.running > 0) {
    parts.push(`${counts.running}/${counts.total} 路子 Agent 运行中`);
  }
  if (counts.deadlock > 0 || counts.stalled > 0) {
    const warnParts: string[] = [];
    if (counts.deadlock > 0) warnParts.push(`${counts.deadlock} 路残留锁`);
    if (counts.stalled > 0) warnParts.push(`${counts.stalled} 路停滞`);
    parts.push(warnParts.join(" / "));
  }
  if (counts.failed > 0) {
    parts.push(`${counts.failed} 路失败`);
  }
  if (counts.timedOut > 0) {
    parts.push(`${counts.timedOut} 路超时`);
  }
  if (counts.interrupted > 0) {
    parts.push(`${counts.interrupted} 路已中断`);
  }
  if (counts.running === 0 && counts.deadlock === 0 && counts.stalled === 0) {
    if (counts.done === counts.total) {
      parts.push(`全部 ${counts.total} 路子 Agent 已完成`);
    } else if (counts.done > 0) {
      parts.push(`${counts.done}/${counts.total} 路已完成`);
    }
    if (counts.unmerged > 0) {
      parts.push(`${counts.unmerged} 路待合并`);
    }
  } else if (counts.done > 0) {
    parts.push(`${counts.done} 路已完成`);
  }
  if (tasksSummary) {
    const taskPart = `任务池 ${tasksSummary.proved}/${tasksSummary.total} 已验证`;
    parts.push(
      tasksSummary.blocked > 0
        ? `${taskPart}（${tasksSummary.blocked} 项待前置）`
        : taskPart,
    );
  }
  const activeActivities = descendants
    .filter((d) => d.topic.status === "running" && d.liveAction?.badge)
    .map((d) => d.liveAction!.badge)
    .filter((badge, idx, arr) => arr.indexOf(badge) === idx)
    .slice(0, 3);
  if (activeActivities.length > 0) {
    parts.push(`当前活动：${activeActivities.join(" / ")}`);
  }

  const recentBoard = (boardEntries || []).slice(-5).reverse();

  return {
    rootName: topic.name,
    descendants,
    counts,
    effectiveStatus,
    hasActiveDescendants,
    completionPct,
    headline: parts.join(" · ") || `${counts.total} 路子 Agent 协作中`,
    tasksSummary,
    recentBoard,
  };
}

// [INPUT]: 依赖 ./filters、./format 的 CST 感知时间解析、./hierarchy 与 ../types 的 TopicSummary/TopicStatus/PeerState
// [OUTPUT]: 导出 BOARD_COLUMNS 五列定义、naturalColumnForStatus（含 peerState needs_you 注意力归列）、orderColumns、moveItem 与 buildBoardColumns 看板分列投影器
// [POS]: dashboard/web/src/lib 的五列看板领域模型层，支持全部/主任务/含子Peer 三档范围与家族状态上浮
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import type { PeerState, TopicStatus, TopicSummary } from "../types";
import {
  isAttentionStatus,
  isNeedsYouTopic,
  matchesTopicFilters,
  type DashboardFilters,
} from "./filters";
import { parsePeerTimestampMs } from "./format";
import {
  buildTopicHierarchy,
  hasActiveTopicFilters,
  hasPeerCollaboration,
  matchRootFamily,
  type TopicFamilyRollup,
} from "./hierarchy";

export type BoardScope = "orchestrated" | "roots" | "all";

export const BOARD_COLUMNS = [
  {
    id: "pinned",
    title: "Pinned",
    description: "人工关注",
    tone: "neutral",
  },
  {
    id: "attention",
    title: "Attention",
    description: "残留锁 · 卡住 · 待介入",
    tone: "red",
  },
  {
    id: "running",
    title: "Running",
    description: "实时执行中",
    tone: "green",
  },
  {
    id: "unmerged",
    title: "Pending Land",
    description: "待合入代码（worktree）",
    tone: "blue",
  },
  {
    id: "done",
    title: "Done",
    description: "已完成与已归档",
    tone: "neutral",
  },
  {
    id: "failed",
    title: "Failed",
    description: "历史失败",
    tone: "red",
  },
] as const;

export type BoardColumnId = (typeof BOARD_COLUMNS)[number]["id"];
export type ReadonlyColumnId = Exclude<BoardColumnId, "pinned">;
export type ColumnOrder = BoardColumnId[];
export type ManualOrders = Partial<Record<ReadonlyColumnId, string[]>>;

export interface BoardPreferences {
  pinnedTopicNames: string[];
  manualOrders: ManualOrders;
  columnOrder: ColumnOrder;
  boardScope?: BoardScope;
}

export interface BoardColumnModel {
  id: BoardColumnId;
  title: string;
  description: string;
  tone: string;
  topics: TopicSummary[];
  rollups?: Map<string, TopicFamilyRollup>;
  matchedDescendants?: Map<string, Set<string>>;
}

export const DEFAULT_COLUMN_ORDER: ColumnOrder = BOARD_COLUMNS.map(
  (column) => column.id,
);

export function naturalColumnForStatus(
  status: TopicStatus,
  peerState: PeerState | null = null,
): ReadonlyColumnId {
  if (isAttentionStatus(status)) return "attention";
  if (status === "running") return "running";
  if (peerState === "needs_you" && status !== "merged") return "attention";
  if (status === "unmerged") return "unmerged";
  if (status === "failed") return "failed";
  return "done";
}

function needsYouFor(
  topic: TopicSummary,
  rollup?: Map<string, TopicFamilyRollup>,
): PeerState | null {
  if (isNeedsYouTopic(topic)) return "needs_you";
  const family = rollup?.get(topic.name);
  if (family?.descendants.some((child) => isNeedsYouTopic(child))) {
    return "needs_you";
  }
  return topic.peerState ?? null;
}

function timestamp(
  topic: TopicSummary,
  rollups?: Map<string, TopicFamilyRollup>,
) {
  const iso = rollups?.get(topic.name)?.latestUpdatedAt || topic.updatedAt || "";
  const value = parsePeerTimestampMs(iso);
  return value === null ? Number.NEGATIVE_INFINITY : value;
}

function effectiveStatusFor(
  topic: TopicSummary,
  rollups?: Map<string, TopicFamilyRollup>,
): TopicStatus {
  return rollups?.get(topic.name)?.effectiveStatus || topic.status;
}

function defaultCompare(
  columnId: BoardColumnId,
  left: TopicSummary,
  right: TopicSummary,
  rollups?: Map<string, TopicFamilyRollup>,
) {
  if (columnId === "attention") {
    const rank = (topic: TopicSummary) =>
      effectiveStatusFor(topic, rollups) === "deadlock" ? 0 : 1;
    const byStatus = rank(left) - rank(right);
    if (byStatus) return byStatus;
  }
  return (
    timestamp(right, rollups) - timestamp(left, rollups) ||
    left.name.localeCompare(right.name)
  );
}

function applyManualOrder(
  topics: TopicSummary[],
  order: string[] | undefined,
  columnId: BoardColumnId,
  rollups?: Map<string, TopicFamilyRollup>,
) {
  if (!order?.length) {
    return [...topics].sort((left, right) =>
      defaultCompare(columnId, left, right, rollups),
    );
  }
  const positions = new Map(order.map((name, index) => [name, index]));
  return [...topics].sort((left, right) => {
    const leftIndex = positions.get(left.name);
    const rightIndex = positions.get(right.name);
    if (leftIndex !== undefined && rightIndex !== undefined) {
      return leftIndex - rightIndex;
    }
    if (leftIndex !== undefined) return -1;
    if (rightIndex !== undefined) return 1;
    return defaultCompare(columnId, left, right, rollups);
  });
}

export function orderColumns(order: ColumnOrder) {
  const valid = order.filter((id, index) =>
    BOARD_COLUMNS.some((column) => column.id === id) &&
    order.indexOf(id) === index,
  );
  return BOARD_COLUMNS.map((column) => column.id)
    .filter((id) => !valid.includes(id))
    .reduce(
      (result, id) => [...result, id],
      [...valid],
    );
}

export function buildBoardColumns(
  topics: TopicSummary[],
  filters: DashboardFilters,
  preferences: BoardPreferences,
): BoardColumnModel[] {
  const scope: BoardScope = preferences.boardScope ?? "roots";
  const pinnedSet = new Set(preferences.pinnedTopicNames);
  const grouped: Record<ReadonlyColumnId, TopicSummary[]> = {
    attention: [],
    running: [],
    unmerged: [],
    done: [],
    failed: [],
  };

  if (scope === "roots" || scope === "orchestrated") {
    const onlyOrchestrated = scope === "orchestrated";
    const hierarchy = buildTopicHierarchy(topics);
    const filtersActive = hasActiveTopicFilters(filters);
    const matchedDescendants = new Map<string, Set<string>>();
    const pinned: TopicSummary[] = [];

    for (const name of preferences.pinnedTopicNames) {
      const topic = hierarchy.byName.get(name);
      if (!topic) continue;
      const rollup = hierarchy.rollups.get(name);
      const inFamily =
        hasPeerCollaboration(topic, rollup) || hierarchy.parentOf.has(name);
      if (onlyOrchestrated && !inFamily) continue;
      if (rollup) {
        const match = matchRootFamily(topic, rollup, filters);
        if (!match.matched) continue;
        if (filtersActive && match.matchedDescendantNames.size > 0) {
          matchedDescendants.set(name, match.matchedDescendantNames);
        }
        pinned.push(topic);
      } else if (matchesTopicFilters(topic, filters)) {
        pinned.push(topic);
      }
    }

    for (const root of hierarchy.roots) {
      if (pinnedSet.has(root.name)) continue;
      const rollup = hierarchy.rollups.get(root.name);
      if (onlyOrchestrated && !hasPeerCollaboration(root, rollup)) continue;
      const match = matchRootFamily(root, rollup, filters);
      if (!match.matched) continue;
      if (filtersActive && match.matchedDescendantNames.size > 0) {
        matchedDescendants.set(root.name, match.matchedDescendantNames);
      }
      const status = rollup ? rollup.effectiveStatus : root.status;
      grouped[
        naturalColumnForStatus(status, needsYouFor(root, hierarchy.rollups))
      ].push(root);
    }

    for (const status of Object.keys(grouped) as ReadonlyColumnId[]) {
      grouped[status] = applyManualOrder(
        grouped[status],
        preferences.manualOrders[status],
        status,
        hierarchy.rollups,
      );
    }

    const values: Record<BoardColumnId, TopicSummary[]> = {
      pinned,
      ...grouped,
    };

    return orderColumns(preferences.columnOrder).map((id) => {
      const definition = BOARD_COLUMNS.find((column) => column.id === id)!;
      return {
        ...definition,
        topics: values[id],
        rollups: hierarchy.rollups,
        matchedDescendants,
      };
    });
  }

  const visible = topics.filter((topic) => matchesTopicFilters(topic, filters));
  const byId = new Map(visible.map((topic) => [topic.name, topic]));
  const pinned = preferences.pinnedTopicNames
    .map((name) => byId.get(name))
    .filter((topic): topic is TopicSummary => Boolean(topic));
  for (const topic of visible) {
    if (pinnedSet.has(topic.name)) continue;
    grouped[
      naturalColumnForStatus(topic.status, topic.peerState ?? null)
    ].push(topic);
  }
  for (const status of Object.keys(grouped) as ReadonlyColumnId[]) {
    grouped[status] = applyManualOrder(
      grouped[status],
      preferences.manualOrders[status],
      status,
    );
  }
  const values: Record<BoardColumnId, TopicSummary[]> = {
    pinned,
    ...grouped,
  };
  return orderColumns(preferences.columnOrder).map((id) => {
    const definition = BOARD_COLUMNS.find((column) => column.id === id)!;
    return {
      ...definition,
      topics: values[id],
    };
  });
}

export function moveItem<T>(items: T[], from: number, to: number) {
  if (from === to || from < 0 || to < 0 || from >= items.length) return items;
  const next = [...items];
  const [item] = next.splice(from, 1);
  next.splice(Math.min(to, next.length), 0, item);
  return next;
}

export interface TopicDropInput {
  topicStatus: TopicStatus;
  sourceColumn: BoardColumnId;
  targetColumn: BoardColumnId;
}

export type TopicDropDecision =
  | { type: "reorder" }
  | { type: "pin"; notice?: string }
  | { type: "unpin"; notice?: string }
  | { type: "blocked"; notice: string };

export function resolveTopicDrop({
  topicStatus,
  sourceColumn,
  targetColumn,
}: TopicDropInput): TopicDropDecision {
  if (sourceColumn === targetColumn) return { type: "reorder" };
  if (targetColumn === "pinned") return { type: "pin" };
  if (sourceColumn === "pinned") {
    const natural = naturalColumnForStatus(topicStatus);
    return {
      type: "unpin",
      notice:
        targetColumn === natural
          ? undefined
          : "已取消置顶；只读状态以 ~/.peer 实时同步为准。",
    };
  }
  return {
    type: "blocked",
    notice: "状态列由 ~/.peer 只读同步；请拖入置顶关注或在本列内排序。",
  };
}

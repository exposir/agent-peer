import type { TopicStatus, TopicSummary } from "../types";
import {
  isAttentionStatus,
  matchesTopicFilters,
  type DashboardFilters,
} from "./filters";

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
    description: "死锁与卡住",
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
}

export interface BoardColumnModel {
  id: BoardColumnId;
  title: string;
  description: string;
  tone: string;
  topics: TopicSummary[];
}

export const DEFAULT_COLUMN_ORDER: ColumnOrder = BOARD_COLUMNS.map(
  (column) => column.id,
);

export function naturalColumnForStatus(status: TopicStatus): ReadonlyColumnId {
  if (isAttentionStatus(status)) return "attention";
  if (status === "running") return "running";
  if (status === "unmerged") return "unmerged";
  if (status === "failed") return "failed";
  return "done";
}

function timestamp(topic: TopicSummary) {
  const value = Date.parse(topic.updatedAt || "");
  return Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY;
}

function defaultCompare(columnId: BoardColumnId, left: TopicSummary, right: TopicSummary) {
  if (columnId === "attention") {
    const rank = (topic: TopicSummary) =>
      topic.status === "deadlock" ? 0 : 1;
    const byStatus = rank(left) - rank(right);
    if (byStatus) return byStatus;
  }
  return (
    timestamp(right) - timestamp(left) || left.name.localeCompare(right.name)
  );
}

function applyManualOrder(
  topics: TopicSummary[],
  order: string[] | undefined,
  columnId: BoardColumnId,
) {
  if (!order?.length) {
    return [...topics].sort((left, right) =>
      defaultCompare(columnId, left, right),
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
    return defaultCompare(columnId, left, right);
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
) {
  const visible = topics.filter((topic) => matchesTopicFilters(topic, filters));
  const pinnedSet = new Set(preferences.pinnedTopicNames);
  const byId = new Map(visible.map((topic) => [topic.name, topic]));
  const pinned = preferences.pinnedTopicNames
    .map((name) => byId.get(name))
    .filter((topic): topic is TopicSummary => Boolean(topic));
  const grouped: Record<ReadonlyColumnId, TopicSummary[]> = {
    attention: [],
    running: [],
    unmerged: [],
    done: [],
    failed: [],
  };
  for (const topic of visible) {
    if (pinnedSet.has(topic.name)) continue;
    grouped[naturalColumnForStatus(topic.status)].push(topic);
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

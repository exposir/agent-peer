// [INPUT]: 依赖 ./board 的列映射与数组重排工具及 ../types 的 TopicStatus/PeerState
// [OUTPUT]: 导出 planTopicDrop 纯函数，裁决置顶移入移出、同列手动排序与跨只读状态列非法拖拽拦截提示
// [POS]: dashboard/web/src/lib 的看板卡片拖拽落点规划器，将拖拽手势转化为确定性 Store 状态变更指令
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import type { PeerState, TopicStatus } from "../types";
import {
  moveItem,
  naturalColumnForStatus,
  type BoardColumnId,
  type ReadonlyColumnId,
} from "./board";

export interface TopicDropPlanInput {
  sourceColumn: BoardColumnId;
  targetColumn: BoardColumnId;
  topicName: string;
  topicStatus: TopicStatus;
  peerState?: PeerState | null;
  overTopicName?: string | null;
  pinnedTopicNames: string[];
  targetColumnNames: string[];
}

export type TopicDropPlan =
  | { type: "none" }
  | { type: "pin"; pinnedTopicNames: string[] }
  | { type: "reorder-pinned"; pinnedTopicNames: string[] }
  | {
      type: "unpin";
      pinnedTopicNames: string[];
      manualOrder?: { column: ReadonlyColumnId; names: string[] };
      notice?: string;
    }
  | {
      type: "reorder-column";
      column: ReadonlyColumnId;
      names: string[];
    }
  | { type: "blocked"; notice: string };

const READONLY_NOTICE =
  "状态列由 ~/.peer 只读同步；请拖入置顶关注或在本列内排序。";
const PIN_REMOVED_NOTICE =
  "已取消置顶；只读状态会回到 ~/.peer 实时判定的事实列。";

function insertionIndex(order: string[], overTopicName?: string | null) {
  if (!overTopicName) return order.length;
  const index = order.indexOf(overTopicName);
  return index >= 0 ? index : order.length;
}

function insertTopic(
  order: string[],
  topicName: string,
  overTopicName?: string | null,
) {
  const withoutTopic = order.filter((name) => name !== topicName);
  const index = insertionIndex(withoutTopic, overTopicName);
  withoutTopic.splice(index, 0, topicName);
  return withoutTopic;
}

export function planTopicDrop({
  sourceColumn,
  targetColumn,
  topicName,
  topicStatus,
  peerState = null,
  overTopicName,
  pinnedTopicNames,
  targetColumnNames,
}: TopicDropPlanInput): TopicDropPlan {
  if (sourceColumn === targetColumn) {
    if (targetColumn === "pinned") {
      const from = pinnedTopicNames.indexOf(topicName);
      const to = overTopicName
        ? pinnedTopicNames.indexOf(overTopicName)
        : pinnedTopicNames.length - 1;
      if (from < 0 || to < 0 || from === to) return { type: "none" };
      return {
        type: "reorder-pinned",
        pinnedTopicNames: moveItem(pinnedTopicNames, from, to),
      };
    }
    const from = targetColumnNames.indexOf(topicName);
    const to = overTopicName
      ? targetColumnNames.indexOf(overTopicName)
      : targetColumnNames.length - 1;
    if (from < 0 || to < 0 || from === to) return { type: "none" };
    return {
      type: "reorder-column",
      column: targetColumn,
      names: moveItem(targetColumnNames, from, to),
    };
  }

  if (targetColumn === "pinned") {
    return {
      type: "pin",
      pinnedTopicNames: insertTopic(
        pinnedTopicNames,
        topicName,
        overTopicName,
      ),
    };
  }

  if (sourceColumn === "pinned") {
    const pinnedWithoutTopic = pinnedTopicNames.filter(
      (name) => name !== topicName,
    );
    const natural = naturalColumnForStatus(topicStatus, peerState);
    if (targetColumn === natural) {
      return {
        type: "unpin",
        pinnedTopicNames: pinnedWithoutTopic,
        manualOrder: {
          column: targetColumn,
          names: insertTopic(targetColumnNames, topicName, overTopicName),
        },
      };
    }
    return {
      type: "unpin",
      pinnedTopicNames: pinnedWithoutTopic,
      notice: PIN_REMOVED_NOTICE,
    };
  }

  return {
    type: "blocked",
    notice: READONLY_NOTICE,
  };
}

// [INPUT]: 依赖 ../types 的 TopicDetail 与 TopicSummary
// [OUTPUT]: 导出 InspectorTab 类型、DEFAULT_INSPECTOR_TAB_ORDER、orderInspectorTabs 与 defaultInspectorTab 智能默认标签推导器
// [POS]: dashboard/web/src/lib 的详情抽屉标签策略层，按话题活跃态与编排家族规模选择初始激活标签
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import type { TopicDetail, TopicSummary } from "../types";

export type InspectorTab = "live" | "flow" | "transcript" | "plan" | "branches";

export const DEFAULT_INSPECTOR_TAB_ORDER: readonly InspectorTab[] = [
  "live",
  "flow",
  "transcript",
  "plan",
  "branches",
];

export function orderInspectorTabs(
  order?: readonly InspectorTab[] | null,
): InspectorTab[] {
  const valid = (order || []).filter(
    (id, index, arr): id is InspectorTab =>
      DEFAULT_INSPECTOR_TAB_ORDER.includes(id) && arr.indexOf(id) === index,
  );
  return DEFAULT_INSPECTOR_TAB_ORDER.filter((id) => !valid.includes(id)).reduce(
    (result, id) => [...result, id],
    [...valid],
  );
}

const LIVE_DEFAULT_STATUSES = new Set([
  "running",
  "stalled",
  "deadlock",
]);

export function defaultInspectorTab(
  topic: Pick<
    TopicSummary,
    "status" | "hasPlan" | "branches" | "parent" | "hasBoard" | "boardSummary"
  > | null,
  detail?: TopicDetail | null,
  options?: {
    role?: "primary" | "drilled";
    sameFamilyAsParent?: boolean;
    hasActiveDescendants?: boolean;
  },
): InspectorTab {
  if (!topic) return "transcript";
  if (LIVE_DEFAULT_STATUSES.has(topic.status) || options?.hasActiveDescendants) {
    return "live";
  }
  if (
    topic.hasPlan ||
    Boolean(detail?.plan?.nodes?.length) ||
    Boolean(detail?.plan?.raw)
  ) {
    return "plan";
  }
  const hasOwnBranches = (topic.branches?.length ?? 0) > 0;
  if (options?.role === "drilled") {
    return hasOwnBranches && !options.sameFamilyAsParent ? "flow" : "transcript";
  }
  if (
    hasOwnBranches ||
    Boolean(topic.parent) ||
    Boolean(topic.hasBoard) ||
    Boolean(topic.boardSummary?.posts || topic.boardSummary?.tasksTotal)
  ) {
    return "flow";
  }
  return "transcript";
}

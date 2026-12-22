import type { TopicDetail, TopicSummary } from "../types";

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
  options?: { role?: "primary" | "drilled"; sameFamilyAsParent?: boolean },
): "live" | "flow" | "transcript" | "plan" | "branches" {
  if (!topic) return "transcript";
  if (LIVE_DEFAULT_STATUSES.has(topic.status)) return "live";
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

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
  if (
    (topic.branches?.length ?? 0) > 0 ||
    Boolean(topic.parent) ||
    Boolean(topic.hasBoard) ||
    Boolean(topic.boardSummary?.posts || topic.boardSummary?.tasksTotal)
  ) {
    return "flow";
  }
  return "transcript";
}

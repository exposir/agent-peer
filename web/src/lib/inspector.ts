import type { TopicDetail, TopicSummary } from "../types";

const LIVE_DEFAULT_STATUSES = new Set([
  "running",
  "stalled",
  "deadlock",
]);

export function defaultInspectorTab(
  topic: Pick<TopicSummary, "status" | "hasPlan"> | null,
  detail?: TopicDetail | null,
): "live" | "transcript" | "plan" | "branches" {
  if (!topic) return "transcript";
  if (LIVE_DEFAULT_STATUSES.has(topic.status)) return "live";
  if (
    topic.hasPlan ||
    Boolean(detail?.plan?.nodes?.length) ||
    Boolean(detail?.plan?.raw)
  ) {
    return "plan";
  }
  return "transcript";
}

import type { TopicSummary } from "../types";

export interface DashboardFilters {
  query: string;
  agent: string;
  repo: string;
  attentionOnly: boolean;
}

export const EMPTY_FILTERS: DashboardFilters = {
  query: "",
  agent: "all",
  repo: "all",
  attentionOnly: false,
};

export function isAttentionStatus(status: TopicSummary["status"]) {
  return status === "deadlock" || status === "stalled";
}

export function matchesTopicFilters(
  topic: TopicSummary,
  filters: DashboardFilters,
) {
  if (filters.attentionOnly && !isAttentionStatus(topic.status)) return false;
  if (filters.agent !== "all" && (topic.agent || "unknown") !== filters.agent) {
    return false;
  }
  if (filters.repo !== "all" && (topic.repoName || "unknown") !== filters.repo) {
    return false;
  }
  const query = filters.query.trim().toLocaleLowerCase();
  if (!query) return true;
  return [
    topic.displayTitle,
    topic.displaySummary,
    topic.name,
    topic.agent,
    topic.repoName,
    topic.cwd,
    topic.session,
    topic.parent,
  ]
    .filter(Boolean)
    .join("\n")
    .toLocaleLowerCase()
    .includes(query);
}

export function filterTopics(
  topics: TopicSummary[],
  filters: DashboardFilters,
) {
  return topics.filter((topic) => matchesTopicFilters(topic, filters));
}

export function getAgentOptions(topics: TopicSummary[]) {
  return [...new Set(topics.map((topic) => topic.agent || "unknown"))].sort(
    (left, right) => left.localeCompare(right, "zh-CN"),
  );
}

export function getRepoOptions(topics: TopicSummary[]) {
  return [...new Set(topics.map((topic) => topic.repoName || "unknown"))].sort(
    (left, right) => left.localeCompare(right, "zh-CN"),
  );
}

export function countActiveAlerts(topics: TopicSummary[]) {
  return topics.filter((topic) => isAttentionStatus(topic.status)).length;
}

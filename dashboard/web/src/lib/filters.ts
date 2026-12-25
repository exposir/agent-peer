// [INPUT]: 依赖 ../types 的 TopicSummary
// [OUTPUT]: 导出 DashboardFilters、EMPTY_FILTERS、isAttentionStatus、isNeedsYouTopic、isAttentionTopic、matchesTopicFilters、filterTopics 及 Agent/Repo 选项提取器
// [POS]: dashboard/web/src/lib 的多维筛选判定真源，被 Board、Tree、Canvas 与 TopBar 统一调用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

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

export function isNeedsYouTopic(
  topic: Pick<TopicSummary, "peerState" | "status">,
) {
  return topic.peerState === "needs_you" && topic.status !== "merged";
}

export function isAttentionTopic(
  topic: Pick<TopicSummary, "peerState" | "status">,
) {
  return isAttentionStatus(topic.status) || isNeedsYouTopic(topic);
}

export function matchesTopicFilters(
  topic: TopicSummary,
  filters: DashboardFilters,
) {
  if (filters.attentionOnly && !isAttentionTopic(topic)) return false;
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
  return topics.filter(isAttentionTopic).length;
}

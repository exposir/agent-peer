import type { TopicSummary } from "../types";
import { matchesTopicFilters, type DashboardFilters } from "./filters";

export interface TopicTreeNode extends TopicSummary {
  children: TopicTreeNode[];
}

function breakCycles(parentOf: Map<string, string>, names: string[]) {
  for (const start of [...names].sort()) {
    const trail: string[] = [];
    let cursor = start;
    while (parentOf.has(cursor)) {
      if (trail.includes(cursor)) {
        parentOf.delete(cursor);
        break;
      }
      trail.push(cursor);
      cursor = parentOf.get(cursor)!;
    }
  }
}

export function buildTopicTree(topics: TopicSummary[]) {
  const nodes = new Map<string, TopicTreeNode>();
  for (const topic of topics) {
    if (!topic?.name || nodes.has(topic.name)) continue;
    nodes.set(topic.name, { ...topic, children: [] });
  }
  const parentOf = new Map<string, string>();
  for (const topic of topics) {
    if (topic.parent && topic.parent !== topic.name && nodes.has(topic.parent)) {
      parentOf.set(topic.name, topic.parent);
    }
    for (const branch of topic.branches || []) {
      if (
        branch &&
        branch !== topic.name &&
        nodes.has(branch) &&
        !parentOf.has(branch)
      ) {
        parentOf.set(branch, topic.name);
      }
    }
  }
  breakCycles(parentOf, [...nodes.keys()]);
  for (const [childName, parentName] of parentOf) {
    nodes.get(parentName)?.children.push(nodes.get(childName)!);
  }
  return [...nodes.values()].filter((node) => !parentOf.has(node.name));
}

export function filterTopicTree(
  nodes: TopicTreeNode[],
  filters: DashboardFilters,
): TopicTreeNode[] {
  const result: TopicTreeNode[] = [];
  for (const node of nodes) {
    const children = filterTopicTree(node.children, filters);
    if (matchesTopicFilters(node, filters) || children.length > 0) {
      result.push({ ...node, children });
    }
  }
  return result;
}

export function countTreeNodes(nodes: TopicTreeNode[]): number {
  return nodes.reduce(
    (count, node) => count + 1 + countTreeNodes(node.children),
    0,
  );
}

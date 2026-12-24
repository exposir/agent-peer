import type { TopicSummary } from "../types";
import { matchesTopicFilters, type DashboardFilters } from "./filters";
import { buildTopicHierarchy, type TopicFamilyRollup } from "./hierarchy";

export interface TopicTreeNode extends TopicSummary {
  children: TopicTreeNode[];
  rollup?: TopicFamilyRollup;
}

export function buildTopicTree(topics: TopicSummary[]) {
  const hierarchy = buildTopicHierarchy(topics);
  const nodes = new Map<string, TopicTreeNode>();
  for (const topic of hierarchy.byName.values()) {
    nodes.set(topic.name, {
      ...topic,
      children: [],
      rollup: hierarchy.rollups.get(topic.name),
    });
  }
  for (const [childName, parentName] of hierarchy.parentOf) {
    const child = nodes.get(childName);
    const parent = nodes.get(parentName);
    if (child && parent) {
      parent.children.push(child);
    }
  }
  return hierarchy.roots
    .map((root) => nodes.get(root.name))
    .filter((node): node is TopicTreeNode => Boolean(node));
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

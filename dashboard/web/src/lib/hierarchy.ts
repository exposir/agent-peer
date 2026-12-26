// [INPUT]: 依赖 ./filters、./format 的 CST 感知时间解析与 ../types 的 TopicSummary/UsageStats
// [OUTPUT]: 导出 buildTopicHierarchy 多级家族树构建器（含全路径、状态优先级上浮、CST 感知时间排序、用量汇总）及 hasPeerCollaboration/shortChildLabel
// [POS]: dashboard/web/src/lib 的主从话题拓扑聚合核心，为 Board、Tree、Canvas 与 Live 提供一致的家族视图
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import type { TopicStatus, TopicSummary, UsageStats } from "../types";
import { isAttentionStatus, matchesTopicFilters, type DashboardFilters } from "./filters";
import { parsePeerTimestampMs } from "./format";
export { parsePeerTimestampMs };

export interface TopicFamilyCounts {
  total: number;
  running: number;
  attention: number;
  deadlock: number;
  stalled: number;
  unmerged: number;
  failed: number;
  merged: number;
  done: number;
}

export interface TopicFamilyRollup {
  rootName: string;
  effectiveStatus: TopicStatus;
  descendants: TopicSummary[];
  /** Full ancestor-to-descendant route path from rootName to each descendant (e.g. [root, b1, b1.c1]) */
  paths: Record<string, string[]>;
  counts: TopicFamilyCounts;
  usage: UsageStats | null;
  latestUpdatedAt: string | null;
  maxRunningElapsedSec: number | null;
  totalRunningProcs: number;
}

export interface TopicHierarchyIndex {
  byName: Map<string, TopicSummary>;
  parentOf: Map<string, string>;
  childrenOf: Map<string, TopicSummary[]>;
  roots: TopicSummary[];
  rootOf: Map<string, string>;
  rollups: Map<string, TopicFamilyRollup>;
}

const STATUS_PRIORITY: Record<TopicStatus, number> = {
  deadlock: 0,
  stalled: 1,
  running: 2,
  unmerged: 3,
  failed: 4,
  merged: 5,
  idle: 6,
};

function timestampMs(value: string | null | undefined): number {
  const parsed = parsePeerTimestampMs(value);
  return parsed === null ? Number.NEGATIVE_INFINITY : parsed;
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

function compareDescendants(left: TopicSummary, right: TopicSummary): number {
  const byStatus = STATUS_PRIORITY[left.status] - STATUS_PRIORITY[right.status];
  if (byStatus !== 0) return byStatus;
  const leftMs = timestampMs(left.updatedAt);
  const rightMs = timestampMs(right.updatedAt);
  const leftValid = Number.isFinite(leftMs);
  const rightValid = Number.isFinite(rightMs);
  if (leftValid && rightValid) {
    if (rightMs !== leftMs) return rightMs - leftMs;
  } else if (leftValid !== rightValid) {
    return rightValid ? 1 : -1;
  }
  return left.name.localeCompare(right.name);
}

function aggregateFamilyUsage(members: TopicSummary[]): UsageStats | null {
  let hasUsage = false;
  let turns = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let costUsd = 0;
  let durationMs = 0;

  for (const member of members) {
    const u = member.usage;
    if (!u) continue;
    hasUsage = true;
    turns += u.turns || 0;
    inputTokens += u.inputTokens || 0;
    outputTokens += u.outputTokens || 0;
    cacheReadTokens += u.cacheReadTokens || 0;
    cacheWriteTokens += u.cacheWriteTokens || 0;
    costUsd += u.costUsd || 0;
    durationMs += u.durationMs || 0;
  }

  if (!hasUsage) return null;
  return {
    turns,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens: inputTokens + outputTokens,
    costUsd: Math.round(costUsd * 1e6) / 1e6,
    durationMs,
  };
}

function computeEffectiveStatus(
  root: TopicSummary,
  descendants: TopicSummary[],
  counts: TopicFamilyCounts,
): TopicStatus {
  if (root.status === "deadlock" || counts.deadlock > 0) return "deadlock";
  if (root.status === "stalled" || counts.stalled > 0) return "stalled";
  if (root.status === "running" || counts.running > 0) return "running";
  if (root.status === "unmerged" || counts.unmerged > 0) return "unmerged";
  if (root.status === "failed") return "failed";
  // A pure anchor root (0 turns of its own) whose every descendant failed is a failed orchestration.
  if (
    descendants.length > 0 &&
    root.turns === 0 &&
    counts.failed === descendants.length
  ) {
    return "failed";
  }
  return root.status;
}

export function buildTopicHierarchy(topics: TopicSummary[]): TopicHierarchyIndex {
  const byName = new Map<string, TopicSummary>();
  for (const topic of topics) {
    if (!topic?.name || byName.has(topic.name)) continue;
    byName.set(topic.name, topic);
  }

  const parentOf = new Map<string, string>();
  for (const topic of byName.values()) {
    if (
      topic.parent &&
      topic.parent !== topic.name &&
      byName.has(topic.parent)
    ) {
      parentOf.set(topic.name, topic.parent);
    }
    for (const branch of topic.branches || []) {
      if (
        branch &&
        branch !== topic.name &&
        byName.has(branch) &&
        !parentOf.has(branch)
      ) {
        parentOf.set(branch, topic.name);
      }
    }
  }
  breakCycles(parentOf, [...byName.keys()]);

  const childrenOf = new Map<string, TopicSummary[]>();
  for (const [childName, parentName] of parentOf) {
    const child = byName.get(childName);
    if (!child) continue;
    const list = childrenOf.get(parentName);
    if (list) list.push(child);
    else childrenOf.set(parentName, [child]);
  }

  const roots = [...byName.values()].filter((topic) => !parentOf.has(topic.name));
  const rootOf = new Map<string, string>();
  const rollups = new Map<string, TopicFamilyRollup>();

  const collectDescendants = (
    name: string,
    trail: string[],
    assignRoot: string | null,
    out: TopicSummary[],
    paths: Record<string, string[]>,
    visited: Set<string>,
  ) => {
    const direct = childrenOf.get(name) || [];
    for (const child of direct) {
      if (visited.has(child.name)) continue;
      visited.add(child.name);
      if (assignRoot) rootOf.set(child.name, assignRoot);
      const childPath = [...trail, child.name];
      paths[child.name] = childPath;
      out.push(child);
      collectDescendants(child.name, childPath, assignRoot, out, paths, visited);
    }
  };

  const buildRollupFor = (node: TopicSummary, assignRoot: boolean) => {
    if (assignRoot) rootOf.set(node.name, node.name);
    const descendants: TopicSummary[] = [];
    const paths: Record<string, string[]> = {};
    collectDescendants(
      node.name,
      [node.name],
      assignRoot ? node.name : null,
      descendants,
      paths,
      new Set([node.name]),
    );
    descendants.sort(compareDescendants);

    const counts: TopicFamilyCounts = {
      total: descendants.length,
      running: 0,
      attention: 0,
      deadlock: 0,
      stalled: 0,
      unmerged: 0,
      failed: 0,
      merged: 0,
      done: 0,
    };

    for (const child of descendants) {
      if (child.status === "deadlock") {
        counts.deadlock += 1;
        counts.attention += 1;
      } else if (child.status === "stalled") {
        counts.stalled += 1;
        counts.attention += 1;
      } else if (child.status === "running") {
        counts.running += 1;
      } else if (child.status === "unmerged") {
        counts.unmerged += 1;
      } else if (child.status === "failed") {
        counts.failed += 1;
      } else if (child.status === "merged") {
        counts.merged += 1;
        counts.done += 1;
      } else {
        counts.done += 1;
      }
    }

    const members = [node, ...descendants];
    let latestUpdatedAt = node.updatedAt || null;
    let latestMs = timestampMs(latestUpdatedAt);
    let maxRunningElapsedSec: number | null = null;
    let totalRunningProcs = 0;

    for (const member of members) {
      const ms = timestampMs(member.updatedAt);
      if (ms > latestMs) {
        latestMs = ms;
        latestUpdatedAt = member.updatedAt || null;
      }
      if (member.running) {
        const elapsed = member.running.elapsedSec;
        if (
          typeof elapsed === "number" &&
          Number.isFinite(elapsed) &&
          (maxRunningElapsedSec === null || elapsed > maxRunningElapsedSec)
        ) {
          maxRunningElapsedSec = elapsed;
        }
        totalRunningProcs += member.running.children?.length || 0;
      }
    }

    const effectiveStatus = computeEffectiveStatus(node, descendants, counts);
    rollups.set(node.name, {
      rootName: node.name,
      effectiveStatus,
      descendants,
      paths,
      counts,
      usage: aggregateFamilyUsage(members),
      latestUpdatedAt,
      maxRunningElapsedSec,
      totalRunningProcs,
    });
  };

  for (const root of roots) {
    buildRollupFor(root, true);
  }
  // Also compute subtree rollups for intermediate branches that have children
  // so pinned sub-branches retain subtree status, usage, and descendant search matching.
  for (const topic of byName.values()) {
    if (!rollups.has(topic.name) && childrenOf.has(topic.name)) {
      buildRollupFor(topic, false);
    }
  }

  return {
    byName,
    parentOf,
    childrenOf,
    roots,
    rootOf,
    rollups,
  };
}

export function hasPeerCollaboration(
  topic: TopicSummary,
  rollup?: TopicFamilyRollup,
): boolean {
  if (rollup && rollup.counts.total > 0) return true;
  return Boolean(topic.branches && topic.branches.length > 0);
}

export function isFamilyAttention(rollup: TopicFamilyRollup | undefined, fallback: TopicStatus): boolean {
  return isAttentionStatus(rollup ? rollup.effectiveStatus : fallback);
}

/**
 * In grouped root mode, a root family matches the active filters if either
 * the root itself or any descendant matches. Returns matched descendant names
 * so the UI can auto-expand matching branches on search.
 */
export function matchRootFamily(
  root: TopicSummary,
  rollup: TopicFamilyRollup | undefined,
  filters: DashboardFilters,
): { matched: boolean; matchedDescendantNames: Set<string> } {
  const descendants = rollup?.descendants || [];
  const rootMatches = matchesTopicFilters(root, filters);
  const matchedDescendantNames = new Set<string>();

  for (const child of descendants) {
    if (matchesTopicFilters(child, filters)) {
      matchedDescendantNames.add(child.name);
    }
  }

  return {
    matched: rootMatches || matchedDescendantNames.size > 0,
    matchedDescendantNames,
  };
}

export function hasActiveTopicFilters(filters: DashboardFilters): boolean {
  return (
    Boolean(filters.query.trim()) ||
    filters.agent !== "all" ||
    filters.repo !== "all" ||
    filters.attentionOnly
  );
}

export function shortChildLabel(childName: string, parentName: string): string {
  const prefix = `${parentName}.`;
  if (childName.startsWith(prefix) && childName.length > prefix.length) {
    return childName.slice(prefix.length);
  }
  const dot = childName.lastIndexOf(".");
  if (dot > 0 && dot < childName.length - 1) {
    return childName.slice(dot + 1);
  }
  return childName;
}

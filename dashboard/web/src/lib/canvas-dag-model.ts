// [INPUT]: 依赖 ../types 的 BoardTaskBrief/TopicSummary、./canvas-geometry 的 STAGE_GAP_MS/稳定时间排序/连线色调与 ./hierarchy 的 shortChildLabel
// [OUTPUT]: 导出 topicSandboxMode、topicModeChip、taskStatusTone、computeTaskRanks、resolveOwnerTopicName 与 computeTopicStages 多阶段与任务拓扑纯函数
// [POS]: dashboard/web/src/lib 的画布 DAG 语义模型模块，供 canvas-dag.ts、canvas-swimlane.ts 与渲染组件调用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import type { BoardTaskBrief, TopicSummary } from "../types";
import {
  STAGE_GAP_MS,
  compareStableChildren,
  stableCreatedMs,
  type CanvasEdge,
} from "./canvas-geometry";
import { shortChildLabel } from "./hierarchy";

export type CanvasEdgeTone = CanvasEdge["tone"];
export type TopicModeChip = "WORKTREE" | "READONLY" | "INHERIT";

export function topicSandboxMode(
  topic: TopicSummary | null | undefined,
): "worktree" | "readonly" | "shared" | null {
  if (!topic) return null;
  if (
    topic.sandboxMode === "worktree" ||
    topic.sandboxMode === "readonly" ||
    topic.sandboxMode === "shared"
  ) {
    return topic.sandboxMode;
  }
  if (topic.readonly) return "readonly";
  return null;
}

export function topicModeChip(
  topic: TopicSummary | null | undefined,
): TopicModeChip | null {
  if (!topic) return null;
  const mode = topicSandboxMode(topic);
  if (mode === "readonly") return "READONLY";
  if (mode === "worktree") return "WORKTREE";
  if (topic.inheritFrom) return "INHERIT";
  return null;
}

export function taskStatusTone(status: string | null | undefined): CanvasEdgeTone {
  const normalized = String(status || "").toLowerCase();
  if (normalized === "done" || normalized === "proved" || normalized === "closed") {
    return "green";
  }
  if (
    normalized === "claimed" ||
    normalized === "in_progress" ||
    normalized === "claimed_running"
  ) {
    return "blue";
  }
  if (normalized === "refuted" || normalized === "failed" || normalized === "blocked") {
    return "red";
  }
  if (normalized === "open" || normalized === "pending") return "amber";
  return "neutral";
}

export function computeTaskRanks(tasks: BoardTaskBrief[]): Map<number, number> {
  const byId = new Map<number, BoardTaskBrief>();
  for (const task of tasks) {
    if (task && Number.isFinite(task.id)) byId.set(task.id, task);
  }
  const memo = new Map<number, number>();
  const visiting = new Set<number>();

  const rankOf = (id: number): number => {
    if (memo.has(id)) return memo.get(id)!;
    if (visiting.has(id)) return 0;
    const task = byId.get(id);
    if (!task || !task.dependsOn || task.dependsOn.length === 0) {
      memo.set(id, 0);
      return 0;
    }
    visiting.add(id);
    let maxParent = -1;
    for (const depId of task.dependsOn) {
      if (byId.has(depId)) {
        maxParent = Math.max(maxParent, rankOf(depId));
      }
    }
    visiting.delete(id);
    const rank = maxParent + 1;
    memo.set(id, rank);
    return rank;
  };

  for (const task of byId.values()) rankOf(task.id);
  return memo;
}

export function resolveOwnerTopicName(
  owner: string | null | undefined,
  candidates: TopicSummary[],
  clusterId: string,
): string | null {
  const key = String(owner ?? "").trim();
  if (!key) return null;
  const lower = key.toLowerCase();

  const exact = candidates.find((topic) => topic.name === key);
  if (exact) return exact.name;

  const shortMatch = candidates.find(
    (topic) => shortChildLabel(topic.name, clusterId) === key,
  );
  if (shortMatch) return shortMatch.name;

  const suffixMatches = candidates.filter((topic) =>
    topic.name.endsWith(`.${key}`),
  );
  if (suffixMatches.length === 1) return suffixMatches[0].name;

  const dashMatches = candidates.filter((topic) => {
    const label = shortChildLabel(topic.name, clusterId);
    const tail = label.includes("-")
      ? label.slice(label.lastIndexOf("-") + 1)
      : label;
    return tail.toLowerCase() === lower;
  });
  if (dashMatches.length === 1) return dashMatches[0].name;

  if (
    (lower === "root" || lower === "lead" || lower === "main") &&
    candidates.length > 0
  ) {
    const roots = candidates.filter((topic) =>
      topic.name === clusterId || (!topic.parent && topic.name === clusterId),
    );
    if (roots.length === 1) return roots[0].name;
    const byCluster = candidates.find((topic) => topic.name === clusterId);
    if (byCluster) return byCluster.name;
  }
  return null;
}

export interface TopicStageComputation {
  stages: Map<string, number>;
  stageCount: number;
  inheritEdges: Array<{ fromName: string; toName: string }>;
}

export interface TopicStageOptions {
  depthOf?: Map<string, number>;
  clusterId?: string;
  rootName?: string;
  tasks?: BoardTaskBrief[];
  root?: TopicSummary;
}

export function computeTopicStages(
  descendants: TopicSummary[],
  options: TopicStageOptions = {},
): TopicStageComputation {
  const byName = new Map<string, TopicSummary>();
  for (const topic of descendants) byName.set(topic.name, topic);
  const clusterId = options.clusterId || options.rootName || "";
  const stages = new Map<string, number>();
  const inheritEdges: Array<{ fromName: string; toName: string }> = [];

  const depthGroups = new Map<number, TopicSummary[]>();
  for (const topic of descendants) {
    const depth = options.depthOf?.get(topic.name) ?? 1;
    const bucket = depthGroups.get(depth);
    if (bucket) bucket.push(topic);
    else depthGroups.set(depth, [topic]);
  }

  for (const group of depthGroups.values()) {
    const sorted = [...group].sort((left, right) => {
      const leftMs = stableCreatedMs(left);
      const rightMs = stableCreatedMs(right);
      if (leftMs !== rightMs) return leftMs - rightMs;
      return compareStableChildren(left, right);
    });
    let wave = 0;
    let previousMs: number | null = null;
    for (const topic of sorted) {
      const ms = stableCreatedMs(topic);
      if (
        previousMs !== null &&
        Number.isFinite(previousMs) &&
        Number.isFinite(ms) &&
        ms - previousMs > STAGE_GAP_MS
      ) {
        wave += 1;
      }
      stages.set(topic.name, wave);
      if (Number.isFinite(ms)) previousMs = ms;
    }
  }

  for (const topic of descendants) {
    const fromName = String(topic.inheritFrom ?? "").trim();
    if (!fromName || fromName === topic.name) continue;
    if (!byName.has(fromName)) continue;
    inheritEdges.push({ fromName, toName: topic.name });
  }

  const tasks = (options.tasks || []).filter((task) =>
    Number.isFinite(task?.id),
  );
  const taskRanks = computeTaskRanks(tasks);
  const candidates = options.root
    ? [options.root, ...descendants]
    : descendants;
  const taskFloor = new Map<string, number>();
  for (const task of tasks) {
    if (!task.dependsOn || task.dependsOn.length === 0) continue;
    const ownerName = resolveOwnerTopicName(task.owner, candidates, clusterId);
    if (!ownerName || !byName.has(ownerName)) continue;
    const floor = taskRanks.get(task.id) ?? 0;
    taskFloor.set(ownerName, Math.max(taskFloor.get(ownerName) ?? 0, floor));
  }

  const inheritFromOf = new Map<string, string>();
  for (const edge of inheritEdges) inheritFromOf.set(edge.toName, edge.fromName);

  const maxIterations = Math.max(1, descendants.length + 1);
  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    let changed = false;
    for (const topic of descendants) {
      const current = stages.get(topic.name) ?? 0;
      let next = Math.max(current, taskFloor.get(topic.name) ?? 0);
      const fromName = inheritFromOf.get(topic.name);
      if (fromName && byName.has(fromName)) {
        const fromStage = stages.get(fromName) ?? 0;
        next = Math.max(next, fromStage + 1);
      }
      if (next !== current) {
        stages.set(topic.name, next);
        changed = true;
      }
    }
    if (!changed) break;
  }

  let stageCount = 0;
  for (const value of stages.values()) {
    stageCount = Math.max(stageCount, value + 1);
  }
  return { stages, stageCount, inheritEdges };
}

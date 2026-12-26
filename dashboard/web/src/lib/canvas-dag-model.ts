// [INPUT]: 依赖 ../types 的 BoardTaskBrief/TopicSummary、./canvas-geometry 的连线色调类型与 ./hierarchy 的 shortChildLabel
// [OUTPUT]: 导出 topicSandboxMode、topicModeChip、taskStatusTone、computeTaskRanks、resolveOwnerTopicName 与 computeTopicStages 显式因果链阶段纯函数
// [POS]: dashboard/web/src/lib 的画布拓扑语义模型模块，供 canvas-dag.ts、canvas-swimlane.ts 与渲染组件调用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import type { BoardTaskBrief, TopicSummary } from "../types";
import { type CanvasEdge } from "./canvas-geometry";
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
  const stages = new Map<string, number>();
  for (const topic of descendants) {
    byName.set(topic.name, topic);
    stages.set(topic.name, 0);
  }
  const clusterId = options.clusterId || options.rootName || "";
  const inheritEdges: Array<{ fromName: string; toName: string }> = [];
  const incoming = new Map<string, Set<string>>();
  const addIncoming = (toName: string, fromName: string) => {
    if (!byName.has(toName) || !byName.has(fromName) || toName === fromName) {
      return;
    }
    const set = incoming.get(toName);
    if (set) set.add(fromName);
    else incoming.set(toName, new Set([fromName]));
  };

  for (const topic of descendants) {
    const fromName = String(topic.inheritFrom ?? "").trim();
    if (!fromName || fromName === topic.name) continue;
    if (!byName.has(fromName)) continue;
    inheritEdges.push({ fromName, toName: topic.name });
    addIncoming(topic.name, fromName);
  }

  const tasks = (options.tasks || []).filter((task) =>
    Number.isFinite(task?.id),
  );
  const taskRanks = computeTaskRanks(tasks);
  const candidates = options.root
    ? [options.root, ...descendants]
    : descendants;

  const ownerBranchOfTask = new Map<number, string>();
  for (const task of tasks) {
    const ownerName = resolveOwnerTopicName(task.owner, candidates, clusterId);
    if (ownerName && byName.has(ownerName)) {
      ownerBranchOfTask.set(task.id, ownerName);
    }
  }

  const taskFloor = new Map<string, number>();
  for (const task of tasks) {
    if (!task.dependsOn || task.dependsOn.length === 0) continue;
    const ownerName = ownerBranchOfTask.get(task.id);
    if (!ownerName) continue;
    const rank = taskRanks.get(task.id) ?? 0;
    taskFloor.set(ownerName, Math.max(taskFloor.get(ownerName) ?? 0, rank));
    for (const depId of task.dependsOn) {
      const depOwner = ownerBranchOfTask.get(depId);
      if (!depOwner || depOwner === ownerName) continue;
      addIncoming(ownerName, depOwner);
    }
  }

  const stageCap = Math.max(1, descendants.length + tasks.length);
  const maxIterations = Math.max(1, descendants.length + 1);
  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    let changed = false;
    for (const topic of descendants) {
      const current = stages.get(topic.name) ?? 0;
      let next = Math.max(current, taskFloor.get(topic.name) ?? 0);
      for (const fromName of incoming.get(topic.name) || []) {
        next = Math.max(next, (stages.get(fromName) ?? 0) + 1);
      }
      next = Math.min(next, stageCap);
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

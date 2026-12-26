// [INPUT]: 依赖 ../types 的 BoardTaskBrief/TopicSummary 与 ./canvas-dag-model 的 resolveOwnerTopicName
// [OUTPUT]: 导出 isAttentionBranch、isTerminalTaskStatus 与 computeClusterVisibility（输出可见 descendants/tasks、hiddenBranchCount、hideableBranchCount 与 isMixed）
// [POS]: dashboard/web/src/lib 的画布「隐藏已完成」单真源裁剪模块，供 canvas-dag、canvas-swimlane 与 canvas-layout 在布局前过滤混合簇分支、终态任务与祖先闭包
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import type { BoardTaskBrief, TopicSummary } from "../types";
import { resolveOwnerTopicName } from "./canvas-dag-model";

export interface ClusterVisibilityOptions {
  hideCompleted?: boolean;
  keepTopicNames?: readonly string[];
}

export interface ClusterVisibilityInput extends ClusterVisibilityOptions {
  root: TopicSummary;
  descendants: TopicSummary[];
  tasks?: BoardTaskBrief[];
  parentOf: ReadonlyMap<string, string>;
}

export interface ClusterVisibilityResult {
  descendants: TopicSummary[];
  tasks: BoardTaskBrief[];
  hiddenBranchCount: number;
  hideableBranchCount: number;
  isMixed: boolean;
}

const ATTENTION_STATUSES = new Set(["running", "stalled", "deadlock", "failed", "unmerged"]);
const PENDING_WORKTREE_STATES = new Set(["pending", "branch-only", "unknown"]);
const TERMINAL_TASK_STATUSES = new Set(["proved", "done", "refuted", "failed"]);

export function isAttentionBranch(topic: TopicSummary): boolean {
  if (ATTENTION_STATUSES.has(topic.status)) return true;
  const peerState = topic.peerState ?? null;
  const merged =
    Boolean(topic.merged) ||
    Boolean(topic.mergedAt) ||
    topic.status === "merged" ||
    peerState === "merged";
  if (peerState === "needs_you" && !merged) return true;
  const worktreeState = topic.worktreeState ?? null;
  return worktreeState !== null && PENDING_WORKTREE_STATES.has(worktreeState);
}

export function isTerminalTaskStatus(status: string | null | undefined): boolean {
  return TERMINAL_TASK_STATUSES.has(String(status ?? "").trim().toLowerCase());
}

export function computeClusterVisibility(
  input: ClusterVisibilityInput,
): ClusterVisibilityResult {
  const { root, descendants, parentOf, hideCompleted = false } = input;
  const validTasks = (input.tasks || []).filter((task) =>
    Boolean(task && Number.isFinite(task.id)),
  );
  const attentionBranches = descendants.filter(isAttentionBranch);
  const isMixed = attentionBranches.length > 0 || isAttentionBranch(root);
  if (!isMixed) {
    return {
      descendants,
      tasks: validTasks,
      hiddenBranchCount: 0,
      hideableBranchCount: 0,
      isMixed: false,
    };
  }
  const completedBranches = descendants.filter(
    (branch) => !isAttentionBranch(branch),
  );
  const hideableBranchCount = completedBranches.length;
  if (!hideCompleted) {
    return {
      descendants,
      tasks: validTasks,
      hiddenBranchCount: 0,
      hideableBranchCount,
      isMixed: true,
    };
  }

  const branchByName = new Map(descendants.map((branch) => [branch.name, branch]));
  const kept = new Set<string>();
  const queue: string[] = [];
  const enqueue = (name: string | null | undefined) => {
    const key = String(name ?? "").trim();
    if (!key || key === root.name || kept.has(key)) return;
    if (!branchByName.has(key)) return;
    kept.add(key);
    queue.push(key);
  };

  for (const branch of attentionBranches) enqueue(branch.name);
  for (const name of input.keepTopicNames || []) enqueue(name);

  const visibleTasks = validTasks.filter(
    (task) => !isTerminalTaskStatus(task.status),
  );
  const candidates = [root, ...descendants];
  for (const task of visibleTasks) {
    enqueue(resolveOwnerTopicName(task.owner, candidates, root.name));
  }

  while (queue.length > 0) {
    const name = queue.shift()!;
    const topic = branchByName.get(name);
    if (!topic) continue;
    enqueue(parentOf.get(name));
    enqueue(topic.inheritFrom);
  }

  const visibleDescendants = descendants.filter(
    (branch) => isAttentionBranch(branch) || kept.has(branch.name),
  );
  return {
    descendants: visibleDescendants,
    tasks: visibleTasks,
    hiddenBranchCount: descendants.length - visibleDescendants.length,
    hideableBranchCount,
    isMixed: true,
  };
}

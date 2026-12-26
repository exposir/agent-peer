// [INPUT]: 依赖 ./filters、./format 的 CST 感知时间解析与 ../types 的编排节点/黑板任务/帖子类型
// [OUTPUT]: 导出 resolveRootTopic、orchestrationModeLabel、isStragglerNode、computeSpanGeometry、buildTaskTree、buildReplyThreads 与 Token/美元格式化器
// [POS]: dashboard/web/src/lib 的编排流业务计算层，支撑慢分支检测、甘特条几何投影、任务树及回复线程组装
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { matchesTopicFilters, type DashboardFilters } from "./filters";
import { parsePeerTimestampMs } from "./format";
import type {
  BoardEntry,
  BoardTask,
  OrchestrationMode,
  OrchestrationNode,
  TopicStatus,
  TopicSummary,
} from "../types";

export interface OrchestrationRun {
  rootName: string;
  root: TopicSummary;
  topics: TopicSummary[];
  branchTopics: TopicSummary[];
  nodeCount: number;
  branchCount: number;
  runningCount: number;
  failedCount: number;
  attention: boolean;
  active: boolean;
  tasksTotal: number;
  tasksDone: number;
  posts: number;
  converged: boolean;
  hasBoard: boolean;
  tokens: number;
  costUsd: number;
  updatedAt: string | null;
  updatedMs: number;
  status: TopicStatus;
  mode: OrchestrationMode;
  isMulti: boolean;
}

export const ORCHESTRATION_MODE_LABELS: Record<OrchestrationMode, string> = {
  discuss_async: "async",
  discuss: "discuss",
  spawn: "spawn",
  fork: "fork",
  plan: "plan",
  solo: "solo",
};

export function orchestrationModeLabel(mode: string | null | undefined) {
  if (!mode) return "solo";
  return (
    ORCHESTRATION_MODE_LABELS[mode as OrchestrationMode] || String(mode)
  );
}

function timestampMs(value: string | null | undefined) {
  if (!value) return Number.NEGATIVE_INFINITY;
  const parsed = parsePeerTimestampMs(value);
  return parsed === null ? Number.NEGATIVE_INFINITY : parsed;
}

function buildParentMap(topics: TopicSummary[]) {
  const names = new Set(topics.map((topic) => topic.name));
  const parentOf = new Map<string, string>();
  for (const topic of topics) {
    if (
      topic.parent &&
      topic.parent !== topic.name &&
      names.has(topic.parent)
    ) {
      parentOf.set(topic.name, topic.parent);
    }
    for (const branch of topic.branches || []) {
      if (
        branch &&
        branch !== topic.name &&
        names.has(branch) &&
        !parentOf.has(branch)
      ) {
        parentOf.set(branch, topic.name);
      }
    }
  }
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
  return { parentOf, names };
}

function walkRoot(parentOf: Map<string, string>, name: string) {
  let cursor = name;
  const seen = new Set<string>();
  while (parentOf.has(cursor) && !seen.has(cursor)) {
    seen.add(cursor);
    cursor = parentOf.get(cursor)!;
  }
  return cursor;
}

export function resolveRootTopic(
  topics: TopicSummary[],
  name: string | null | undefined,
) {
  if (!name) return null;
  const unique = new Map<string, TopicSummary>();
  for (const topic of topics) {
    if (!topic?.name || unique.has(topic.name)) continue;
    unique.set(topic.name, topic);
  }
  if (!unique.has(name)) return null;
  const { parentOf } = buildParentMap([...unique.values()]);
  return walkRoot(parentOf, name);
}

function inferMode({
  root,
  branchTopics,
  hasBoard,
  posts,
  tasksTotal,
}: {
  root: TopicSummary;
  branchTopics: TopicSummary[];
  hasBoard: boolean;
  posts: number;
  tasksTotal: number;
}): OrchestrationMode {
  const branchCount = branchTopics.length;
  if (tasksTotal > 0) return "discuss_async";
  if (hasBoard || posts > 0 || root.name.startsWith("discuss-")) {
    return "discuss";
  }
  if (root.name.startsWith("spawn-")) return "spawn";
  if (root.hasPlan) return "plan";
  if (branchCount === 0) return "solo";
  if (
    root.worktreeBranch ||
    branchTopics.some((topic) => Boolean(topic.worktreeBranch))
  ) {
    return "fork";
  }
  return "spawn";
}

function sumUsage(topics: TopicSummary[]) {
  let tokens = 0;
  let costUsd = 0;
  for (const topic of topics) {
    const usage = topic.usage;
    if (!usage) continue;
    const total = Number.isFinite(usage.totalTokens)
      ? usage.totalTokens
      : (usage.inputTokens || 0) + (usage.outputTokens || 0);
    tokens += Number.isFinite(total) ? total : 0;
    costUsd += Number.isFinite(usage.costUsd) ? usage.costUsd : 0;
  }
  return { tokens, costUsd };
}

function buildRun(rootName: string, members: TopicSummary[]): OrchestrationRun {
  const root = members.find((topic) => topic.name === rootName) || members[0];
  const branchTopics = members
    .filter((topic) => topic.name !== rootName)
    .sort((left, right) => left.name.localeCompare(right.name));

  const runningCount = members.filter(
    (topic) => topic.status === "running",
  ).length;
  const failedCount = members.filter(
    (topic) => topic.status === "failed",
  ).length;
  const deadlock = members.some((topic) => topic.status === "deadlock");
  const stalled = members.some((topic) => topic.status === "stalled");
  const attention = deadlock || stalled;
  const active = runningCount > 0 || attention;

  const boardSummaries = members
    .map((topic) => topic.boardSummary)
    .filter(
      (summary): summary is NonNullable<TopicSummary["boardSummary"]> =>
        Boolean(summary),
    );
  const posts = boardSummaries.reduce(
    (max, summary) => Math.max(max, summary.posts || 0),
    0,
  );
  const tasksTotal = boardSummaries.reduce(
    (max, summary) => Math.max(max, summary.tasksTotal || 0),
    0,
  );
  const tasksDone = boardSummaries.reduce(
    (max, summary) => Math.max(max, summary.tasksDone || 0),
    0,
  );
  const converged = boardSummaries.some((summary) => summary.converged);
  const hasBoard =
    members.some((topic) => topic.hasBoard) ||
    posts > 0 ||
    tasksTotal > 0 ||
    converged;

  const { tokens, costUsd } = sumUsage(members);

  let latestMs = Number.NEGATIVE_INFINITY;
  let updatedAt: string | null = null;
  for (const topic of members) {
    const value = timestampMs(topic.updatedAt);
    if (value > latestMs) {
      latestMs = value;
      updatedAt = topic.updatedAt;
    }
  }

  let status: TopicStatus = root.status;
  if (deadlock) status = "deadlock";
  else if (stalled) status = "stalled";
  else if (runningCount > 0) status = "running";
  else if (failedCount > 0) status = "failed";

  return {
    rootName,
    root,
    topics: members,
    branchTopics,
    nodeCount: members.length,
    branchCount: branchTopics.length,
    runningCount,
    failedCount,
    attention,
    active,
    tasksTotal,
    tasksDone,
    posts,
    converged,
    hasBoard,
    tokens,
    costUsd,
    updatedAt,
    updatedMs: Number.isFinite(latestMs) ? latestMs : 0,
    status,
    mode: inferMode({
      root,
      branchTopics,
      hasBoard,
      posts,
      tasksTotal,
    }),
    isMulti: branchTopics.length > 0 || hasBoard,
  };
}

export function groupOrchestrationRuns(
  topics: TopicSummary[],
  filters: DashboardFilters,
  onlyMulti = false,
) {
  const unique = new Map<string, TopicSummary>();
  for (const topic of topics) {
    if (!topic?.name || unique.has(topic.name)) continue;
    unique.set(topic.name, topic);
  }
  const list = [...unique.values()];
  const { parentOf } = buildParentMap(list);
  const groups = new Map<string, TopicSummary[]>();
  for (const topic of list) {
    const rootName = walkRoot(parentOf, topic.name);
    const members = groups.get(rootName) || [];
    members.push(topic);
    groups.set(rootName, members);
  }

  const runs: OrchestrationRun[] = [];
  for (const [rootName, members] of groups) {
    const matched =
      !filters ||
      members.some((topic) => matchesTopicFilters(topic, filters));
    if (!matched) continue;
    const run = buildRun(rootName, members);
    if (onlyMulti && !run.isMulti) continue;
    runs.push(run);
  }

  runs.sort((left, right) => {
    const activeDelta = Number(right.active) - Number(left.active);
    if (activeDelta !== 0) return activeDelta;
    if (right.updatedMs !== left.updatedMs) {
      return right.updatedMs - left.updatedMs;
    }
    return left.rootName.localeCompare(right.rootName);
  });
  return runs;
}

export function isStragglerNode(
  node: Pick<OrchestrationNode, "durationMs"> | { durationMs?: number },
  medianDurationMs: number,
) {
  const duration = Number(node?.durationMs ?? 0);
  const median = Number(medianDurationMs ?? 0);
  if (!Number.isFinite(duration) || !Number.isFinite(median)) return false;
  if (duration <= 5000 || median <= 0) return false;
  return duration > median * 1.8;
}

export interface TaskTreeNode {
  task: BoardTask;
  depth: number;
  children: TaskTreeNode[];
}

export function buildTaskTree(tasks: BoardTask[]): TaskTreeNode[] {
  const byId = new Map<number, BoardTask>();
  for (const task of tasks || []) {
    if (
      !task ||
      typeof task.id !== "number" ||
      !Number.isFinite(task.id) ||
      task.id <= 0 ||
      byId.has(task.id)
    ) {
      continue;
    }
    byId.set(task.id, task);
  }
  const childrenOf = new Map<number, BoardTask[]>();
  const roots: BoardTask[] = [];
  const ordered = [...byId.values()].sort((left, right) => left.id - right.id);
  for (const task of ordered) {
    const parentId = task.parentId ?? null;
    if (
      parentId !== null &&
      parentId !== task.id &&
      byId.has(parentId)
    ) {
      const siblings = childrenOf.get(parentId) || [];
      siblings.push(task);
      childrenOf.set(parentId, siblings);
    } else {
      roots.push(task);
    }
  }

  const visited = new Set<number>();
  const buildNode = (task: BoardTask, depth: number): TaskTreeNode => {
    visited.add(task.id);
    const children = (childrenOf.get(task.id) || [])
      .filter((child) => !visited.has(child.id))
      .map((child) => buildNode(child, depth + 1));
    return { task, depth, children };
  };

  const tree = roots.map((task) => buildNode(task, 0));
  for (const task of ordered) {
    if (visited.has(task.id)) continue;
    tree.push(buildNode(task, 0));
  }
  return tree;
}

export interface ReplyThreadEntry {
  entry: BoardEntry;
  depth: number;
}

export interface ReplyThread {
  root: BoardEntry;
  replies: ReplyThreadEntry[];
  count: number;
}

export function buildReplyThreads(posts: BoardEntry[]): ReplyThread[] {
  const bySeq = new Map<number, BoardEntry>();
  for (const post of posts || []) {
    if (!post || typeof post.seq !== "number" || bySeq.has(post.seq)) continue;
    bySeq.set(post.seq, post);
  }
  const ordered = [...bySeq.values()].sort(
    (left, right) => left.seq - right.seq,
  );
  const parentOf = new Map<number, number>();
  for (const post of ordered) {
    const replyTo = post.replyTo ?? null;
    if (
      replyTo !== null &&
      replyTo !== post.seq &&
      bySeq.has(replyTo)
    ) {
      parentOf.set(post.seq, replyTo);
    }
  }
  for (const start of ordered) {
    const trail: number[] = [];
    let cursor = start.seq;
    while (parentOf.has(cursor)) {
      if (trail.includes(cursor)) {
        parentOf.delete(cursor);
        break;
      }
      trail.push(cursor);
      cursor = parentOf.get(cursor)!;
    }
  }

  const threadByRoot = new Map<number, ReplyThread>();
  const threads: ReplyThread[] = [];
  for (const post of ordered) {
    let rootSeq = post.seq;
    let depth = 0;
    let cursor = post.seq;
    while (parentOf.has(cursor)) {
      cursor = parentOf.get(cursor)!;
      rootSeq = cursor;
      depth += 1;
    }
    if (rootSeq === post.seq) {
      if (!threadByRoot.has(post.seq)) {
        const thread: ReplyThread = { root: post, replies: [], count: 1 };
        threadByRoot.set(post.seq, thread);
        threads.push(thread);
      }
      continue;
    }
    let thread = threadByRoot.get(rootSeq);
    if (!thread) {
      const rootPost = bySeq.get(rootSeq) || post;
      thread = { root: rootPost, replies: [], count: 1 };
      threadByRoot.set(rootSeq, thread);
      threads.push(thread);
    }
    thread.replies.push({ entry: post, depth });
    thread.count += 1;
  }
  threads.sort((left, right) => left.root.seq - right.root.seq);
  for (const thread of threads) {
    thread.replies.sort((left, right) => left.entry.seq - right.entry.seq);
  }
  return threads;
}

export function computeSpanGeometry(
  span: { startMs: number; endMs: number },
  windowStartMs: number,
  windowDurationMs: number,
) {
  if (!Number.isFinite(windowDurationMs) || windowDurationMs <= 0) {
    return { leftPct: 0, widthPct: 100 };
  }
  const start = Number.isFinite(span.startMs) ? span.startMs : windowStartMs;
  const end = Number.isFinite(span.endMs)
    ? Math.max(span.endMs, start)
    : start;
  const rawLeft = ((start - windowStartMs) / windowDurationMs) * 100;
  const rawWidth = ((end - start) / windowDurationMs) * 100;
  const leftPct = Math.min(98, Math.max(0, rawLeft));
  const widthPct = Math.min(Math.max(2, rawWidth), 100 - leftPct);
  return { leftPct, widthPct };
}

export function formatTokens(value: number | null | undefined) {
  const number = Number(value ?? 0);
  if (!Number.isFinite(number) || number <= 0) return "0";
  const scaled = (divisor: number, suffix: string) => {
    const amount = number / divisor;
    const text = amount.toFixed(1).replace(/\.0$/, "");
    return `${text}${suffix}`;
  };
  if (number >= 1e9) return scaled(1e9, "B");
  if (number >= 1e6) return scaled(1e6, "M");
  if (number >= 1e3) return scaled(1e3, "k");
  return String(Math.round(number));
}

export function formatCostUsd(value: number | null | undefined) {
  const number = Number(value ?? 0);
  if (!Number.isFinite(number) || number <= 0) return "$0.00";
  if (number < 0.01) return `$${number.toFixed(4)}`;
  return `$${number.toFixed(2)}`;
}

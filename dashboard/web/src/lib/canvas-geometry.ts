// [INPUT]: 依赖 ../types 的 TopicSummary/ScopeState/BoardTaskBrief/CanvasVisualMode、./format 的 CST 感知时间解析、./hierarchy 的家族聚合类型与 ./host-scope 的宿主协调器规格
// [OUTPUT]: 导出画布类型契约（含 task/stage/zone/swimlane/roundIndex 槽位、隐藏计数与多轮生命线泳道常量）、synthesizeHostFamily 宿主簇合成器、CST 感知的 timestampMs/stableCreatedMs、运行/待合入状态判定、稳定排序比较器、贝塞尔/互评弧线与自适应视口算法
// [POS]: dashboard/web/src/lib 的无限画布几何与宿主合成纯函数底座，供 canvas-dag、canvas-swimlane、canvas-layout 与 CanvasView 复用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import type {
  BoardTaskBrief,
  CanvasVisualMode,
  ScopeState,
  TopicStatus,
  TopicSummary,
  UsageStats,
} from "../types";
import type { BoardScope } from "./board";
import type { DashboardFilters } from "./filters";
import { parsePeerTimestampMs } from "./format";
export { parsePeerTimestampMs };
import {
  type TopicFamilyCounts,
  type TopicFamilyRollup,
} from "./hierarchy";
import { type HostCoordinatorSpec } from "./host-scope";

export type CanvasMode = "active" | "recent";

export interface PointOffset {
  dx: number;
  dy: number;
}

export interface CanvasCluster {
  id: string;
  root: TopicSummary;
  rollup: TopicFamilyRollup;
  x: number;
  y: number;
  width: number;
  height: number;
  activeCount: number;
  isLive: boolean;
  hiddenBranchCount: number;
  isSyntheticHost?: boolean;
  primaryTopicName: string;
}

export interface CanvasNode {
  id: string;
  kind: "root" | "host" | "child" | "board" | "task";
  clusterId: string;
  topic?: TopicSummary;
  rollup?: TopicFamilyRollup;
  routePath: string[];
  x: number;
  y: number;
  width: number;
  height: number;
  depth: number;
  stage?: number;
  roundIndex?: number;
  task?: BoardTaskBrief;
  isSyntheticHost?: boolean;
  targetTopicName?: string;
}

export type CanvasEdgeKind =
  | "dispatch"
  | "board"
  | "inherit"
  | "stage-flow"
  | "lifeline"
  | "task-dep"
  | "task-owner"
  | "peer-arc";

export interface CanvasEdge {
  id: string;
  clusterId: string;
  fromId: string;
  toId: string;
  kind: CanvasEdgeKind;
  tone: "green" | "blue" | "red" | "amber" | "neutral";
  animated: boolean;
  dashed?: boolean;
  label?: string;
  count?: number;
}

export interface CanvasStageHeader {
  id: string;
  clusterId: string;
  depth: number;
  stage: number;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CanvasSandboxZone {
  id: string;
  clusterId: string;
  depth: number;
  stage: number;
  mode: "worktree" | "readonly";
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CanvasSwimlaneRow {
  id: string;
  clusterId: string;
  topic: TopicSummary;
  label: string;
  roleLabel: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CanvasBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

export interface CanvasGraph {
  clusters: CanvasCluster[];
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  stageHeaders: CanvasStageHeader[];
  sandboxZones: CanvasSandboxZone[];
  swimlanes: CanvasSwimlaneRow[];
  visualMode: CanvasVisualMode;
  bounds: CanvasBounds;
  counts: {
    activeClusters: number;
    runningClusters: number;
    pendingClusters: number;
    recentClusters: number;
    totalNodes: number;
    runningNodes: number;
    hiddenBranches: number;
    hideableBranches: number;
  };
}

export interface CanvasLayoutOptions {
  mode: CanvasMode;
  visualMode?: CanvasVisualMode;
  boardScope?: BoardScope;
  scopes?: readonly ScopeState[];
  recentLimit?: number;
  pinnedClusterOrder?: readonly string[];
  nodeOffsets?: Record<string, PointOffset>;
  clusterOffsets?: Record<string, PointOffset>;
  hideCompleted?: boolean;
  keepTopicNames?: readonly string[];
}

export interface RawClusterLayout {
  id: string;
  root: TopicSummary;
  rollup: TopicFamilyRollup;
  width: number;
  height: number;
  activeCount: number;
  isLive: boolean;
  hiddenBranchCount: number;
  hideableBranchCount: number;
  isSyntheticHost?: boolean;
  primaryTopicName: string;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  stageHeaders: CanvasStageHeader[];
  sandboxZones: CanvasSandboxZone[];
  swimlanes: CanvasSwimlaneRow[];
}

export const ROOT_W = 286;
export const ROOT_H = 134;
export const CHILD_W = 264;
export const CHILD_H = 104;
export const BOARD_W = 212;
export const BOARD_H = 114;
export const TASK_W = 208;
export const TASK_H = 66;

export const COL_GAP = 72;
export const SUBCOL_GAP = 24;
export const ROW_GAP = 16;
export const TASK_COL_GAP = 32;
export const TASK_ROW_GAP = 12;
export const CLUSTER_PAD_X = 24;
export const CLUSTER_PAD_TOP = 46;
export const CLUSTER_PAD_BOTTOM = 22;
export const CLUSTER_GAP_X = 64;
export const CLUSTER_GAP_Y = 52;
export const MAX_SINGLE_COL_CHILDREN = 7;
export const STAGE_HEADER_H = 24;
export const STAGE_HEADER_BAND = 46;
export const ZONE_PAD_X = 8;
export const ZONE_PAD_TOP = 6;
export const ZONE_PAD_BOTTOM = 8;

export const SWIMLANE_HEADER_W = 204;
export const SWIMLANE_NODE_W = 204;
export const SWIMLANE_NODE_H = 78;
export const SWIMLANE_LANE_H = 104;
export const SWIMLANE_LANE_GAP = 12;
export const SWIMLANE_COL_GAP = 44;
export const SWIMLANE_TRACK_OFFSET = 24;
export const SWIMLANE_PARALLEL_WINDOW_MS = 15_000;

export const ACTIVE_STATUSES = new Set<TopicStatus>([
  "deadlock",
  "stalled",
  "running",
  "unmerged",
]);

const BRANCH_SEQ_RE = /\.b(\d+)(?:$|[-.])/;
const NAME_TS_RE = /(\d{8})-(\d{6})/;
export const WAVE_GAP_MS = 15 * 60 * 1000;

function aggregateWorkerUsage(workers: TopicSummary[]): UsageStats | null {
  let has = false;
  let turns = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let costUsd = 0;
  let durationMs = 0;
  for (const w of workers) {
    if (!w.usage) continue;
    has = true;
    turns += w.usage.turns || 0;
    inputTokens += w.usage.inputTokens || 0;
    outputTokens += w.usage.outputTokens || 0;
    cacheReadTokens += w.usage.cacheReadTokens || 0;
    cacheWriteTokens += w.usage.cacheWriteTokens || 0;
    costUsd += w.usage.costUsd || 0;
    durationMs += w.usage.durationMs || 0;
  }
  if (!has) return null;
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

export function synthesizeHostFamily(
  spec: HostCoordinatorSpec,
  workers: TopicSummary[],
): { root: TopicSummary; rollup: TopicFamilyRollup; isSyntheticHost: true; primaryTopicName: string } {
  const ordered = [...workers].sort(compareStableChildren);
  const first = ordered[0];
  const counts: TopicFamilyCounts = {
    total: ordered.length,
    running: 0,
    attention: 0,
    deadlock: 0,
    stalled: 0,
    unmerged: 0,
    failed: 0,
    merged: 0,
    done: 0,
  };
  let latestUpdatedAt: string | null = null;
  let latestUpdatedMs = Number.NEGATIVE_INFINITY;
  let totalRunningProcs = 0;
  let maxRunningElapsedSec: number | null = null;
  for (const w of ordered) {
    if (w.status === "deadlock") {
      counts.deadlock += 1;
      counts.attention += 1;
    } else if (w.status === "stalled") {
      counts.stalled += 1;
      counts.attention += 1;
    } else if (w.status === "running") {
      counts.running += 1;
    } else if (w.status === "unmerged") {
      counts.unmerged += 1;
    } else if (w.status === "failed") {
      counts.failed += 1;
    } else if (w.status === "merged") {
      counts.merged += 1;
      counts.done += 1;
    } else {
      counts.done += 1;
    }
    totalRunningProcs += w.running?.children?.length || 0;
    const elapsed = w.running?.elapsedSec;
    if (typeof elapsed === "number" && Number.isFinite(elapsed)) {
      maxRunningElapsedSec =
        maxRunningElapsedSec === null
          ? elapsed
          : Math.max(maxRunningElapsedSec, elapsed);
    }
    const ms = timestampMs(w.updatedAt);
    if (ms > latestUpdatedMs) {
      latestUpdatedMs = ms;
      latestUpdatedAt = w.updatedAt;
    }
  }
  let effectiveStatus: TopicStatus = "idle";
  if (counts.deadlock > 0) effectiveStatus = "deadlock";
  else if (counts.stalled > 0) effectiveStatus = "stalled";
  else if (counts.running > 0) effectiveStatus = "running";
  else if (counts.unmerged > 0) effectiveStatus = "unmerged";
  else if (counts.failed === ordered.length) effectiveStatus = "failed";
  else if (counts.merged === ordered.length) effectiveStatus = "merged";

  const id = `host:${spec.key}:${first.name}`;
  const paths: Record<string, string[]> = {};
  for (const w of ordered) {
    paths[w.name] = [w.name];
  }
  const usage = aggregateWorkerUsage(ordered);
  const title =
    spec.repoLabel && !spec.label.includes(spec.repoLabel)
      ? `${spec.label} · ${spec.repoLabel}`
      : spec.label;
  const displaySummary =
    spec.hostAgent === "ensemble"
      ? ordered.length === 1
        ? "同 worktree 运行 1 路队员"
        : `同 worktree 并发运行 ${ordered.length} 路队员`
      : ordered.length === 1
        ? "主会话派发 1 路子 peer"
        : `主会话并发派发 ${ordered.length} 路子 peer`;
  const primaryWorker =
    ordered.find((w) => isActiveFamilyStatus(w.status)) || ordered[ordered.length - 1];

  const syntheticRoot: TopicSummary = {
    name: id,
    metaMissing: false,
    agent: spec.hostAgent,
    session: "host",
    cwd: first.cwd,
    repoName: first.repoName,
    created: first.created,
    updatedAt: latestUpdatedAt || first.updatedAt,
    turns: 0,
    parent: null,
    branches: ordered.map((w) => w.name),
    merged: null,
    hasPlan: false,
    quotaFallbackCount: 0,
    status: effectiveStatus,
    deadlock: null,
    running: null,
    displayTitle: title,
    displaySummary,
    summarySource: "heuristic",
    usage,
    hasBoard: false,
  };

  const rollup: TopicFamilyRollup = {
    rootName: id,
    descendants: ordered,
    paths,
    counts,
    effectiveStatus,
    latestUpdatedAt,
    maxRunningElapsedSec,
    usage,
    totalRunningProcs,
  };

  return {
    root: syntheticRoot,
    rollup,
    isSyntheticHost: true,
    primaryTopicName: primaryWorker.name,
  };
}

export function timestampMs(value: string | null | undefined): number {
  const parsed = parsePeerTimestampMs(value);
  return parsed === null ? Number.NEGATIVE_INFINITY : parsed;
}

/**
 * Extracts a stable, immutable creation timestamp so spatial layout never
 * jumps when live log lines bump `updatedAt` every second.
 */
export function stableCreatedMs(topic: TopicSummary): number {
  const created = timestampMs(topic.created);
  if (Number.isFinite(created)) return created;
  const parent = String(topic.parent ?? "").trim();
  if (!parent) {
    const match = NAME_TS_RE.exec(topic.name);
    if (match) {
      const [, ymd, hms] = match;
      const iso = `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}T${hms.slice(0, 2)}:${hms.slice(2, 4)}:${hms.slice(4, 6)}`;
      const parsed = parsePeerTimestampMs(iso);
      if (parsed !== null) return parsed;
    }
  }
  const updated = timestampMs(topic.updatedAt);
  if (Number.isFinite(updated)) return updated;
  return Number.POSITIVE_INFINITY;
}

function branchSequenceNumber(name: string): number {
  const match = BRANCH_SEQ_RE.exec(name);
  return match ? Number(match[1]) : Number.POSITIVE_INFINITY;
}

export function compareStableChildren(a: TopicSummary, b: TopicSummary): number {
  const seqA = branchSequenceNumber(a.name);
  const seqB = branchSequenceNumber(b.name);
  if (seqA !== seqB) return seqA - seqB;
  const createdA = stableCreatedMs(a);
  const createdB = stableCreatedMs(b);
  if (createdA !== createdB) return createdA - createdB;
  return a.name.localeCompare(b.name, undefined, { numeric: true });
}

export function compareStableClusters(
  a: { root: TopicSummary; rollup: TopicFamilyRollup },
  b: { root: TopicSummary; rollup: TopicFamilyRollup },
): number {
  const createdA = stableCreatedMs(a.root);
  const createdB = stableCreatedMs(b.root);
  if (createdA !== createdB) return createdA - createdB;
  return a.root.name.localeCompare(b.root.name, undefined, { numeric: true });
}

export function isActiveFamilyStatus(status: TopicStatus): boolean {
  return ACTIVE_STATUSES.has(status);
}

export function isExecutingFamilyStatus(status: TopicStatus): boolean {
  return status === "running" || status === "stalled" || status === "deadlock";
}

export function edgeToneForTopic(
  topic: TopicSummary | undefined,
): { tone: CanvasEdge["tone"]; animated: boolean } {
  if (!topic) return { tone: "neutral", animated: false };
  if (topic.status === "deadlock") {
    return { tone: "red", animated: true };
  }
  if (topic.status === "failed") {
    if (topic.failureReason === "timeout" || topic.failureReason === "quota") {
      return { tone: "amber", animated: false };
    }
    if (topic.failureReason === "interrupted") {
      return { tone: "neutral", animated: false };
    }
    return { tone: "red", animated: false };
  }
  if (topic.status === "stalled") {
    return { tone: "amber", animated: true };
  }
  if (topic.status === "running") {
    if (topic.running?.phase === "queue_resources") {
      return { tone: "blue", animated: true };
    }
    if (topic.running?.phase === "timeout_tracking") {
      return { tone: "amber", animated: true };
    }
    return { tone: "green", animated: true };
  }
  if (topic.status === "unmerged") {
    return { tone: "blue", animated: false };
  }
  if (topic.status === "merged") {
    return { tone: "green", animated: false };
  }
  return { tone: "neutral", animated: false };
}


export function computeFitViewport(
  bounds: CanvasBounds,
  viewportW: number,
  viewportH: number,
  padding = 56,
): { x: number; y: number; scale: number } {
  if (
    bounds.width <= 0 ||
    bounds.height <= 0 ||
    viewportW <= 0 ||
    viewportH <= 0
  ) {
    return { x: 48, y: 64, scale: 1 };
  }
  const availW = Math.max(120, viewportW - padding * 2);
  const availH = Math.max(120, viewportH - padding * 2 - 44);
  const rawScale = Math.min(availW / bounds.width, availH / bounds.height);
  const scale = Math.max(0.08, Math.min(1.05, Number(rawScale.toFixed(3))));
  const scaledW = bounds.width * scale;
  const scaledH = bounds.height * scale;
  const x = Math.round((viewportW - scaledW) / 2 - bounds.minX * scale);
  const y = Math.round((viewportH - scaledH) / 2 - bounds.minY * scale + 14);
  return { x, y, scale };
}

export function bezierEdgePath(
  from: Pick<CanvasNode, "x" | "y" | "width" | "height">,
  to: Pick<CanvasNode, "x" | "y" | "width" | "height">,
): string {
  const x1 = from.x + from.width;
  const y1 = from.y + from.height / 2;
  const x2 = to.x;
  const y2 = to.y + to.height / 2;
  const dx = Math.max(36, Math.abs(x2 - x1) * 0.48);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

export function peerArcPath(
  from: Pick<CanvasNode, "x" | "y" | "width" | "height">,
  to: Pick<CanvasNode, "x" | "y" | "width" | "height">,
  curveOffset = 0,
): { d: string; midX: number; midY: number } {
  const sameColumn = Math.abs(from.x - to.x) < 60;
  if (sameColumn) {
    const topNode = from.y <= to.y ? from : to;
    const botNode = from.y <= to.y ? to : from;
    const distY = Math.abs(botNode.y - topNode.y);
    if (distY <= CHILD_H + ROW_GAP + 16 && curveOffset === 0) {
      const x1 = topNode.x + topNode.width / 2;
      const y1 = topNode.y + topNode.height;
      const x2 = botNode.x + botNode.width / 2;
      const y2 = botNode.y;
      return {
        d: `M ${x1} ${y1} L ${x2} ${y2}`,
        midX: Math.round((x1 + x2) / 2),
        midY: Math.round((y1 + y2) / 2),
      };
    }
    const x1 = from.x + from.width;
    const y1 = from.y + from.height * 0.65;
    const x2 = to.x + to.width;
    const y2 = to.y + to.height * 0.35;
    const bow = Math.max(18, Math.min(86, 26 + distY * 0.08 + curveOffset));
    const cx = Math.max(x1, x2) + bow;
    return {
      d: `M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`,
      midX: Math.round(Math.max(x1, x2) + bow * 0.76),
      midY: Math.round((y1 + y2) / 2 + curveOffset * 0.35),
    };
  }
  const left = from.x <= to.x ? from : to;
  const right = from.x <= to.x ? to : from;
  const x1 = left.x + left.width * 0.85;
  const y1 = left.y;
  const x2 = right.x + right.width * 0.15;
  const y2 = right.y;
  const lift = Math.max(20, 36 + curveOffset);
  const cy = Math.min(y1, y2) - lift;
  return {
    d: `M ${x1} ${y1} Q ${(x1 + x2) / 2} ${cy}, ${x2} ${y2}`,
    midX: Math.round((x1 + x2) / 2),
    midY: Math.round(cy + lift * 0.45),
  };
}

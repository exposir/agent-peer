import type {
  ScopeState,
  TopicStatus,
  TopicSummary,
  UsageStats,
} from "../types";
import type { BoardScope } from "./board";
import type { DashboardFilters } from "./filters";
import {
  buildTopicHierarchy,
  hasPeerCollaboration,
  matchRootFamily,
  type TopicFamilyCounts,
  type TopicFamilyRollup,
} from "./hierarchy";
import {
  buildScopeLookup,
  resolveTopicHost,
  type HostCoordinatorSpec,
} from "./host-scope";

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
  isSyntheticHost?: boolean;
  primaryTopicName: string;
}

export interface CanvasNode {
  id: string;
  kind: "root" | "host" | "child" | "board";
  clusterId: string;
  topic?: TopicSummary;
  rollup?: TopicFamilyRollup;
  routePath: string[];
  x: number;
  y: number;
  width: number;
  height: number;
  depth: number;
  isSyntheticHost?: boolean;
  targetTopicName?: string;
}

export interface CanvasEdge {
  id: string;
  clusterId: string;
  fromId: string;
  toId: string;
  kind: "dispatch" | "board";
  tone: "green" | "blue" | "red" | "amber" | "neutral";
  animated: boolean;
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
  bounds: CanvasBounds;
  counts: {
    activeClusters: number;
    recentClusters: number;
    totalNodes: number;
    runningNodes: number;
  };
}

export interface CanvasLayoutOptions {
  mode: CanvasMode;
  boardScope?: BoardScope;
  scopes?: readonly ScopeState[];
  recentLimit?: number;
  pinnedClusterOrder?: readonly string[];
  nodeOffsets?: Record<string, PointOffset>;
  clusterOffsets?: Record<string, PointOffset>;
}

const ROOT_W = 286;
const ROOT_H = 134;
const CHILD_W = 264;
const CHILD_H = 104;
const BOARD_W = 212;
const BOARD_H = 114;

const COL_GAP = 72;
const SUBCOL_GAP = 24;
const ROW_GAP = 16;
const CLUSTER_PAD_X = 24;
const CLUSTER_PAD_TOP = 46;
const CLUSTER_PAD_BOTTOM = 22;
const CLUSTER_GAP_X = 64;
const CLUSTER_GAP_Y = 52;
const MAX_SINGLE_COL_CHILDREN = 7;

const ACTIVE_STATUSES = new Set<TopicStatus>([
  "deadlock",
  "stalled",
  "running",
  "unmerged",
]);

const BRANCH_SEQ_RE = /\.b(\d+)(?:$|[-.])/;
const NAME_TS_RE = /(\d{8})-(\d{6})/;
const WAVE_GAP_MS = 15 * 60 * 1000;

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

function synthesizeHostFamily(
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

function timestampMs(value: string | null | undefined): number {
  const parsed = Date.parse(value || "");
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

/**
 * Extracts a stable, immutable creation timestamp so spatial layout never
 * jumps when live log lines bump `updatedAt` every second.
 */
function stableCreatedMs(topic: TopicSummary): number {
  const created = timestampMs(topic.created);
  if (Number.isFinite(created)) return created;
  const match = NAME_TS_RE.exec(topic.name);
  if (match) {
    const [, ymd, hms] = match;
    const iso = `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}T${hms.slice(0, 2)}:${hms.slice(2, 4)}:${hms.slice(4, 6)}`;
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Number.POSITIVE_INFINITY;
}

function branchSequenceNumber(name: string): number {
  const match = BRANCH_SEQ_RE.exec(name);
  return match ? Number(match[1]) : Number.POSITIVE_INFINITY;
}

function compareStableChildren(a: TopicSummary, b: TopicSummary): number {
  const seqA = branchSequenceNumber(a.name);
  const seqB = branchSequenceNumber(b.name);
  if (seqA !== seqB) return seqA - seqB;
  const createdA = stableCreatedMs(a);
  const createdB = stableCreatedMs(b);
  if (createdA !== createdB) return createdA - createdB;
  return a.name.localeCompare(b.name, undefined, { numeric: true });
}

function compareStableClusters(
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

function edgeToneForTopic(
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

interface RawClusterLayout {
  id: string;
  root: TopicSummary;
  rollup: TopicFamilyRollup;
  width: number;
  height: number;
  activeCount: number;
  isLive: boolean;
  isSyntheticHost?: boolean;
  primaryTopicName: string;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
}

function layoutSingleCluster(
  root: TopicSummary,
  rollup: TopicFamilyRollup,
  parentOf: Map<string, string>,
  options?: { isSyntheticHost?: boolean; primaryTopicName?: string },
): RawClusterLayout {
  const isSyntheticHost = Boolean(options?.isSyntheticHost);
  const primaryTopicName = options?.primaryTopicName || root.name;
  const descendants = rollup.descendants;
  const hasBoardHub =
    !isSyntheticHost &&
    Boolean(
      root.hasBoard ||
        root.boardSummary?.posts ||
        root.boardSummary?.tasksTotal ||
        descendants.length > 0,
    );

  // Group descendants by depth (1 = direct child, 2 = grandchild, ...)
  const byDepth = new Map<number, TopicSummary[]>();
  let maxDepth = 0;
  for (const child of descendants) {
    const pathLen = isSyntheticHost ? 2 : (rollup.paths[child.name]?.length ?? 2);
    const depth = Math.max(1, pathLen - 1);
    if (depth > maxDepth) maxDepth = depth;
    const bucket = byDepth.get(depth);
    if (bucket) bucket.push(child);
    else byDepth.set(depth, [child]);
  }

  // Compute each depth layer's internal width and height
  interface DepthColumnSpec {
    depth: number;
    items: TopicSummary[];
    subCols: number;
    rowsPerCol: number;
    width: number;
    height: number;
  }
  const depthSpecs: DepthColumnSpec[] = [];
  for (let d = 1; d <= maxDepth; d += 1) {
    const items = [...(byDepth.get(d) || [])].sort(compareStableChildren);
    if (items.length === 0) continue;
    const subCols =
      items.length > MAX_SINGLE_COL_CHILDREN
        ? Math.min(3, Math.ceil(items.length / MAX_SINGLE_COL_CHILDREN))
        : 1;
    const rowsPerCol = Math.ceil(items.length / subCols);
    const width = subCols * CHILD_W + (subCols - 1) * SUBCOL_GAP;
    const height = rowsPerCol * CHILD_H + Math.max(0, rowsPerCol - 1) * ROW_GAP;
    depthSpecs.push({ depth: d, items, subCols, rowsPerCol, width, height });
  }

  const contentHeight = Math.max(
    ROOT_H,
    hasBoardHub ? BOARD_H : 0,
    ...depthSpecs.map((spec) => spec.height),
  );

  const nodes: CanvasNode[] = [];
  const edges: CanvasEdge[] = [];

  // Root (or synthesized Host Coordinator) node at left column, vertically centered
  const rootX = CLUSTER_PAD_X;
  const rootY = CLUSTER_PAD_TOP + Math.round((contentHeight - ROOT_H) / 2);
  nodes.push({
    id: root.name,
    kind: isSyntheticHost ? "host" : "root",
    clusterId: root.name,
    topic: root,
    rollup,
    routePath: [primaryTopicName],
    x: rootX,
    y: rootY,
    width: ROOT_W,
    height: ROOT_H,
    depth: 0,
    isSyntheticHost,
    targetTopicName: primaryTopicName,
  });

  let cursorX = rootX + ROOT_W;
  const nodeIds = new Set<string>([root.name]);
  const childrenCountInCluster = new Map<string, number>();

  for (const spec of depthSpecs) {
    cursorX += COL_GAP;
    const startY =
      CLUSTER_PAD_TOP + Math.round((contentHeight - spec.height) / 2);
    spec.items.forEach((child, idx) => {
      const colIdx = Math.floor(idx / spec.rowsPerCol);
      const rowIdx = idx % spec.rowsPerCol;
      const x = cursorX + colIdx * (CHILD_W + SUBCOL_GAP);
      const y = startY + rowIdx * (CHILD_H + ROW_GAP);
      const routePath = isSyntheticHost
        ? [child.name]
        : rollup.paths[child.name] || [root.name, child.name];
      nodes.push({
        id: child.name,
        kind: "child",
        clusterId: root.name,
        topic: child,
        routePath,
        x,
        y,
        width: CHILD_W,
        height: CHILD_H,
        depth: spec.depth,
        isSyntheticHost,
        targetTopicName: child.name,
      });
      nodeIds.add(child.name);

      const directParent = parentOf.get(child.name);
      const fromId =
        directParent && nodeIds.has(directParent) ? directParent : root.name;
      childrenCountInCluster.set(
        fromId,
        (childrenCountInCluster.get(fromId) || 0) + 1,
      );
      const { tone, animated } = edgeToneForTopic(child);
      edges.push({
        id: `dispatch:${fromId}->${child.name}`,
        clusterId: root.name,
        fromId,
        toId: child.name,
        kind: "dispatch",
        tone,
        animated,
      });
    });
    cursorX += spec.width;
  }

  if (hasBoardHub) {
    cursorX += COL_GAP;
    const boardId = `board:${root.name}`;
    const boardY = CLUSTER_PAD_TOP + Math.round((contentHeight - BOARD_H) / 2);
    nodes.push({
      id: boardId,
      kind: "board",
      clusterId: root.name,
      topic: root,
      rollup,
      routePath: [root.name],
      x: cursorX,
      y: boardY,
      width: BOARD_W,
      height: BOARD_H,
      depth: maxDepth + 1,
    });

    // Connect leaf nodes (or root if no children) into the shared blackboard hub
    const sources =
      descendants.length > 0
        ? descendants.filter((child) => !childrenCountInCluster.get(child.name))
        : [root];
    const converged = Boolean(root.boardSummary?.converged);
    for (const src of sources) {
      const style = edgeToneForTopic(src);
      edges.push({
        id: `board:${src.name}->${boardId}`,
        clusterId: root.name,
        fromId: src.name,
        toId: boardId,
        kind: "board",
        tone: style.animated ? style.tone : converged ? "green" : "neutral",
        animated: style.animated,
      });
    }
    cursorX += BOARD_W;
  }

  const width = cursorX + CLUSTER_PAD_X;
  const height = CLUSTER_PAD_TOP + contentHeight + CLUSTER_PAD_BOTTOM;
  const activeCount =
    (isSyntheticHost ? 0 : isActiveFamilyStatus(root.status) ? 1 : 0) +
    rollup.counts.running +
    rollup.counts.attention +
    rollup.counts.unmerged;

  return {
    id: root.name,
    root,
    rollup,
    width,
    height,
    activeCount,
    isLive: isActiveFamilyStatus(rollup.effectiveStatus),
    isSyntheticHost,
    primaryTopicName,
    nodes,
    edges,
  };
}

export function buildCanvasGraph(
  topics: TopicSummary[],
  filters: DashboardFilters,
  options: CanvasLayoutOptions,
): CanvasGraph {
  const hierarchy = buildTopicHierarchy(topics);
  const scope: BoardScope = options.boardScope ?? "roots";
  const recentLimit = Math.max(1, options.recentLimit ?? 12);
  const scopeOfTopic = buildScopeLookup(options.scopes);

  interface CandidateFamily {
    root: TopicSummary;
    rollup: TopicFamilyRollup;
    isSyntheticHost?: boolean;
    primaryTopicName?: string;
  }

  const matchedFamilies: CandidateFamily[] = [];
  const standaloneBuckets = new Map<
    string,
    { spec: HostCoordinatorSpec; items: Array<{ root: TopicSummary; rollup: TopicFamilyRollup }> }
  >();

  for (const root of hierarchy.roots) {
    const rollup = hierarchy.rollups.get(root.name);
    if (!rollup) continue;
    if (!matchRootFamily(root, rollup, filters).matched) continue;

    if (rollup.descendants.length === 0) {
      const coord = resolveTopicHost(root, scopeOfTopic);
      if (coord) {
        const bucket = standaloneBuckets.get(coord.key);
        if (bucket) bucket.items.push({ root, rollup });
        else standaloneBuckets.set(coord.key, { spec: coord, items: [{ root, rollup }] });
        continue;
      }
    }
    matchedFamilies.push({ root, rollup });
  }

  // Group standalone peer roots uniformly under their Host Coordinator (for 1..N peers!)
  // so even a single `/peer` dispatch clearly shows `Main Agent -> 1 sub-peer` rather than
  // pretending the sub-peer is an orphan root.
  for (const { spec, items } of standaloneBuckets.values()) {
    const sorted = [...items].sort((a, b) =>
      compareStableChildren(a.root, b.root),
    );
    const waves: Array<Array<{ root: TopicSummary; rollup: TopicFamilyRollup }>> = [];
    for (const item of sorted) {
      const prevWave = waves[waves.length - 1];
      if (!prevWave) {
        waves.push([item]);
        continue;
      }
      const prev = prevWave[prevWave.length - 1];
      const bothLive =
        isActiveFamilyStatus(prev.rollup.effectiveStatus) &&
        isActiveFamilyStatus(item.rollup.effectiveStatus);
      const prevMs = stableCreatedMs(prev.root);
      const curMs = stableCreatedMs(item.root);
      const withinBurst =
        Number.isFinite(prevMs) &&
        Number.isFinite(curMs) &&
        Math.abs(curMs - prevMs) <= WAVE_GAP_MS;
      if (bothLive || withinBurst) {
        prevWave.push(item);
      } else {
        waves.push([item]);
      }
    }
    for (const wave of waves) {
      matchedFamilies.push(
        synthesizeHostFamily(
          spec,
          wave.map((entry) => entry.root),
        ),
      );
    }
  }

  const matchingRoots = matchedFamilies.filter((entry) => {
    if (scope !== "orchestrated") return true;
    if (entry.isSyntheticHost) {
      return entry.rollup.counts.total >= 2;
    }
    return hasPeerCollaboration(entry.root, entry.rollup);
  });

  const activeItems = matchingRoots
    .filter(({ rollup }) => isActiveFamilyStatus(rollup.effectiveStatus))
    .sort(compareStableClusters);

  // For `recent`, select the top N most recently active families, then arrange
  // them in stable spatial order (pinned / immutable creation order) so live
  // SSE log ticks never shuffle card coordinates across the whiteboard.
  const recentItems = [...matchingRoots]
    .sort((a, b) => {
      const aLive = isActiveFamilyStatus(a.rollup.effectiveStatus) ? 0 : 1;
      const bLive = isActiveFamilyStatus(b.rollup.effectiveStatus) ? 0 : 1;
      if (aLive !== bLive) return aLive - bLive;
      const aMulti = a.rollup.counts.total > 0 ? 0 : 1;
      const bMulti = b.rollup.counts.total > 0 ? 0 : 1;
      if (aMulti !== bMulti) return aMulti - bMulti;
      return (
        timestampMs(b.rollup.latestUpdatedAt) -
          timestampMs(a.rollup.latestUpdatedAt) ||
        a.root.name.localeCompare(b.root.name)
      );
    })
    .slice(0, recentLimit)
    .sort(compareStableClusters);

  const chosenBase = options.mode === "active" ? activeItems : recentItems;
  const pinnedIndex = new Map<string, number>();
  if (options.pinnedClusterOrder) {
    options.pinnedClusterOrder.forEach((id, idx) => {
      if (!pinnedIndex.has(id)) pinnedIndex.set(id, idx);
    });
  }
  const chosen =
    pinnedIndex.size > 0
      ? [...chosenBase].sort((a, b) => {
          const ia = pinnedIndex.get(a.root.name);
          const ib = pinnedIndex.get(b.root.name);
          if (ia !== undefined && ib !== undefined) return ia - ib;
          if (ia !== undefined) return -1;
          if (ib !== undefined) return 1;
          return compareStableClusters(a, b);
        })
      : chosenBase;
  const rawClusters = chosen.map((entry) =>
    layoutSingleCluster(entry.root, entry.rollup, hierarchy.parentOf, {
      isSyntheticHost: entry.isSyntheticHost,
      primaryTopicName: entry.primaryTopicName,
    }),
  );

  // Arrange clusters in 1 column for 1-2 items, or 2 balanced masonry columns for 3+ items
  const colCount = rawClusters.length >= 3 ? 2 : 1;
  const colY = new Array<number>(colCount).fill(0);
  const colMaxW = new Array<number>(colCount).fill(0);
  const assignments: Array<{ raw: RawClusterLayout; col: number; y: number }> = [];

  for (const raw of rawClusters) {
    let targetCol = 0;
    for (let c = 1; c < colCount; c += 1) {
      if (colY[c] < colY[targetCol]) targetCol = c;
    }
    assignments.push({ raw, col: targetCol, y: colY[targetCol] });
    colY[targetCol] += raw.height + CLUSTER_GAP_Y;
    if (raw.width > colMaxW[targetCol]) colMaxW[targetCol] = raw.width;
  }

  const colX: number[] = [];
  let accumX = 0;
  for (let c = 0; c < colCount; c += 1) {
    colX.push(accumX);
    accumX += colMaxW[c] + CLUSTER_GAP_X;
  }

  const clusters: CanvasCluster[] = [];
  const nodes: CanvasNode[] = [];
  const edges: CanvasEdge[] = [];
  const nodeOffsets = options.nodeOffsets || {};
  const clusterOffsets = options.clusterOffsets || {};

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let runningNodes = 0;

  for (const { raw, col, y: baseY } of assignments) {
    const cOff = clusterOffsets[raw.id] || { dx: 0, dy: 0 };
    const cx = colX[col] + cOff.dx;
    const cy = baseY + cOff.dy;

    // Track cluster frame expanded if any member node was individually dragged
    let cMinX = cx;
    let cMinY = cy;
    let cMaxX = cx + raw.width;
    let cMaxY = cy + raw.height;

    for (const node of raw.nodes) {
      const nOff = nodeOffsets[node.id] || { dx: 0, dy: 0 };
      const nx = cx + node.x + nOff.dx;
      const ny = cy + node.y + nOff.dy;
      nodes.push({
        ...node,
        x: nx,
        y: ny,
      });
      if (
        node.kind !== "board" &&
        node.kind !== "host" &&
        node.topic?.status === "running"
      ) {
        runningNodes += 1;
      }
      cMinX = Math.min(cMinX, nx - CLUSTER_PAD_X);
      cMinY = Math.min(cMinY, ny - CLUSTER_PAD_TOP);
      cMaxX = Math.max(cMaxX, nx + node.width + CLUSTER_PAD_X);
      cMaxY = Math.max(cMaxY, ny + node.height + CLUSTER_PAD_BOTTOM);
    }

    clusters.push({
      id: raw.id,
      root: raw.root,
      rollup: raw.rollup,
      x: cMinX,
      y: cMinY,
      width: cMaxX - cMinX,
      height: cMaxY - cMinY,
      activeCount: raw.activeCount,
      isLive: raw.isLive,
      isSyntheticHost: raw.isSyntheticHost,
      primaryTopicName: raw.primaryTopicName,
    });

    edges.push(...raw.edges);

    minX = Math.min(minX, cMinX);
    minY = Math.min(minY, cMinY);
    maxX = Math.max(maxX, cMaxX);
    maxY = Math.max(maxY, cMaxY);
  }

  const bounds: CanvasBounds =
    clusters.length > 0
      ? {
          minX,
          minY,
          maxX,
          maxY,
          width: Math.max(1, maxX - minX),
          height: Math.max(1, maxY - minY),
        }
      : { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 };

  return {
    clusters,
    nodes,
    edges,
    bounds,
    counts: {
      activeClusters: activeItems.length,
      recentClusters: recentItems.length,
      totalNodes: nodes.length,
      runningNodes,
    },
  };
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
  const scale = Math.max(0.22, Math.min(1.05, Number(rawScale.toFixed(3))));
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

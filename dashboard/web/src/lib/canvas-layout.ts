// [INPUT]: 依赖 ./hierarchy、./host-scope 的家族与宿主拓扑解析器以及 ./canvas-geometry 的几何常量、类型与排序比较器
// [OUTPUT]: 导出 buildCanvasGraph 多簇 DAG 网格布局引擎（输出运行簇与待合入簇计数、active 模式保留运行中单节点）并重导出全部画布几何类型与视口辅助函数
// [POS]: dashboard/web/src/lib 的无限编排画布排版核心，负责将 1..N 主从家族与宿主会话投影为稳定世界坐标
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import type { TopicSummary } from "../types";
import type { BoardScope } from "./board";
import type { DashboardFilters } from "./filters";
import {
  buildTopicHierarchy,
  hasPeerCollaboration,
  matchRootFamily,
  type TopicFamilyRollup,
} from "./hierarchy";
import {
  buildScopeLookup,
  resolveTopicHost,
  type HostCoordinatorSpec,
} from "./host-scope";
import {
  BOARD_H,
  BOARD_W,
  CHILD_H,
  CHILD_W,
  CLUSTER_GAP_X,
  CLUSTER_GAP_Y,
  CLUSTER_PAD_BOTTOM,
  CLUSTER_PAD_TOP,
  CLUSTER_PAD_X,
  COL_GAP,
  MAX_SINGLE_COL_CHILDREN,
  ROOT_H,
  ROOT_W,
  ROW_GAP,
  SUBCOL_GAP,
  WAVE_GAP_MS,
  bezierEdgePath,
  compareStableChildren,
  compareStableClusters,
  computeFitViewport,
  edgeToneForTopic,
  isActiveFamilyStatus,
  isExecutingFamilyStatus,
  stableCreatedMs,
  synthesizeHostFamily,
  timestampMs,
  type CanvasBounds,
  type CanvasCluster,
  type CanvasEdge,
  type CanvasGraph,
  type CanvasLayoutOptions,
  type CanvasMode,
  type CanvasNode,
  type PointOffset,
} from "./canvas-geometry";

export {
  bezierEdgePath,
  computeFitViewport,
  isActiveFamilyStatus,
  isExecutingFamilyStatus,
  type CanvasBounds,
  type CanvasCluster,
  type CanvasEdge,
  type CanvasGraph,
  type CanvasLayoutOptions,
  type CanvasMode,
  type CanvasNode,
  type PointOffset,
};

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
    // Active mode keeps every executing solo topic visible even outside a
    // multi-peer orchestration so a `peer.sh say` round never disappears.
    const executing =
      options.mode === "active" &&
      isExecutingFamilyStatus(entry.rollup.effectiveStatus);
    if (entry.isSyntheticHost) {
      return entry.rollup.counts.total >= 2 || executing;
    }
    return hasPeerCollaboration(entry.root, entry.rollup) || executing;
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
      runningClusters: activeItems.filter((entry) =>
        isExecutingFamilyStatus(entry.rollup.effectiveStatus),
      ).length,
      pendingClusters: activeItems.filter(
        (entry) => entry.rollup.effectiveStatus === "unmerged",
      ).length,
      recentClusters: recentItems.length,
      totalNodes: nodes.length,
      runningNodes,
    },
  };
}

// [INPUT]: 依赖 ./hierarchy、./host-scope 的家族与宿主拓扑解析器、./canvas-geometry 的几何常量与排序比较器以及 ./canvas-dag、./canvas-swimlane 的簇级布局器（含 hideCompleted/keepTopicNames 透传）
// [OUTPUT]: 导出 buildCanvasGraph 多簇空间拓扑/时序泳道网格布局引擎（输出运行/待合入簇计数与隐藏/可隐藏已完成分支计数、active 模式保留运行中单节点，recent 模式按活跃优先与语义更新时间截取最近簇）并重导出全部画布几何类型与视口辅助函数
// [POS]: dashboard/web/src/lib 的无限编排画布排版核心，负责将 1..N 主从家族与宿主会话投影为稳定世界坐标
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import type { CanvasVisualMode, TopicSummary } from "../types";
import type { BoardScope } from "./board";
import { layoutDagCluster } from "./canvas-dag";
import { layoutSwimlaneCluster } from "./canvas-swimlane";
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
  CLUSTER_GAP_X,
  CLUSTER_GAP_Y,
  CLUSTER_PAD_BOTTOM,
  CLUSTER_PAD_TOP,
  CLUSTER_PAD_X,
  WAVE_GAP_MS,
  bezierEdgePath,
  compareStableChildren,
  compareStableClusters,
  computeFitViewport,
  isActiveFamilyStatus,
  isExecutingFamilyStatus,
  peerArcPath,
  stableCreatedMs,
  synthesizeHostFamily,
  timestampMs,
  type CanvasBounds,
  type CanvasCluster,
  type CanvasEdge,
  type CanvasEdgeKind,
  type CanvasGraph,
  type CanvasLayoutOptions,
  type CanvasMode,
  type CanvasNode,
  type CanvasSandboxZone,
  type CanvasStageHeader,
  type CanvasSwimlaneRow,
  type PointOffset,
  type RawClusterLayout,
} from "./canvas-geometry";

export {
  bezierEdgePath,
  computeFitViewport,
  isActiveFamilyStatus,
  isExecutingFamilyStatus,
  peerArcPath,
  type CanvasBounds,
  type CanvasCluster,
  type CanvasEdge,
  type CanvasEdgeKind,
  type CanvasGraph,
  type CanvasLayoutOptions,
  type CanvasMode,
  type CanvasNode,
  type CanvasSandboxZone,
  type CanvasStageHeader,
  type CanvasSwimlaneRow,
  type PointOffset,
};

export function buildCanvasGraph(
  topics: TopicSummary[],
  filters: DashboardFilters,
  options: CanvasLayoutOptions,
): CanvasGraph {
  const hierarchy = buildTopicHierarchy(topics);
  const scope: BoardScope = options.boardScope ?? "roots";
  const recentLimit = Math.max(1, options.recentLimit ?? 12);
  const scopeOfTopic = buildScopeLookup(options.scopes);
  const visualMode: CanvasVisualMode =
    options.visualMode === "swimlane" ? "swimlane" : "dag";

  interface CandidateFamily {
    root: TopicSummary;
    rollup: TopicFamilyRollup;
    isSyntheticHost?: boolean;
    primaryTopicName?: string;
  }

  const matchedFamilies: CandidateFamily[] = [];
  const standaloneBuckets = new Map<
    string,
    {
      spec: HostCoordinatorSpec;
      items: Array<{ root: TopicSummary; rollup: TopicFamilyRollup }>;
    }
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
        else
          standaloneBuckets.set(coord.key, {
            spec: coord,
            items: [{ root, rollup }],
          });
        continue;
      }
    }
    matchedFamilies.push({ root, rollup });
  }

  for (const { spec, items } of standaloneBuckets.values()) {
    const sorted = [...items].sort((left, right) =>
      compareStableChildren(left.root, right.root),
    );
    const waves: Array<
      Array<{ root: TopicSummary; rollup: TopicFamilyRollup }>
    > = [];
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

  const recentItems = [...matchingRoots]
    .sort((left, right) => {
      const leftLive = isActiveFamilyStatus(left.rollup.effectiveStatus) ? 0 : 1;
      const rightLive = isActiveFamilyStatus(right.rollup.effectiveStatus)
        ? 0
        : 1;
      if (leftLive !== rightLive) return leftLive - rightLive;
      const leftMs = timestampMs(left.rollup.latestUpdatedAt);
      const rightMs = timestampMs(right.rollup.latestUpdatedAt);
      if (leftMs !== rightMs) {
        if (Number.isFinite(leftMs) && Number.isFinite(rightMs)) {
          return rightMs - leftMs;
        }
        if (Number.isFinite(leftMs)) return -1;
        if (Number.isFinite(rightMs)) return 1;
      }
      const leftMulti = left.rollup.counts.total > 0 ? 0 : 1;
      const rightMulti = right.rollup.counts.total > 0 ? 0 : 1;
      if (leftMulti !== rightMulti) return leftMulti - rightMulti;
      return left.root.name.localeCompare(right.root.name);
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
      ? [...chosenBase].sort((left, right) => {
          const leftIdx = pinnedIndex.get(left.root.name);
          const rightIdx = pinnedIndex.get(right.root.name);
          if (leftIdx !== undefined && rightIdx !== undefined) {
            return leftIdx - rightIdx;
          }
          if (leftIdx !== undefined) return -1;
          if (rightIdx !== undefined) return 1;
          return compareStableClusters(left, right);
        })
      : chosenBase;

  const rawClusters: RawClusterLayout[] = chosen.map((entry) => {
    const layoutOptions = {
      isSyntheticHost: entry.isSyntheticHost,
      primaryTopicName: entry.primaryTopicName,
      hideCompleted: options.hideCompleted,
      keepTopicNames: options.keepTopicNames,
    };
    return visualMode === "swimlane"
      ? layoutSwimlaneCluster(
          entry.root,
          entry.rollup,
          hierarchy.parentOf,
          layoutOptions,
        )
      : layoutDagCluster(
          entry.root,
          entry.rollup,
          hierarchy.parentOf,
          layoutOptions,
        );
  });

  const colCount = rawClusters.length >= 3 ? 2 : 1;
  const colY = new Array<number>(colCount).fill(0);
  const colMaxW = new Array<number>(colCount).fill(0);
  const assignments: Array<{ raw: RawClusterLayout; col: number; y: number }> =
    [];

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
  const stageHeaders: CanvasStageHeader[] = [];
  const sandboxZones: CanvasSandboxZone[] = [];
  const swimlanes: CanvasSwimlaneRow[] = [];
  const nodeOffsets = options.nodeOffsets || {};
  const clusterOffsets = options.clusterOffsets || {};

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let runningNodes = 0;
  let hiddenBranches = 0;
  let hideableBranches = 0;

  for (const { raw, col, y: baseY } of assignments) {
    hiddenBranches += raw.hiddenBranchCount;
    hideableBranches += raw.hideableBranchCount;
    const clusterOff = clusterOffsets[raw.id] || { dx: 0, dy: 0 };
    const cx = colX[col] + clusterOff.dx;
    const cy = baseY + clusterOff.dy;

    let cMinX = cx;
    let cMinY = cy;
    let cMaxX = cx + raw.width;
    let cMaxY = cy + raw.height;

    for (const node of raw.nodes) {
      const nodeOff = nodeOffsets[node.id] || { dx: 0, dy: 0 };
      const nx = cx + node.x + nodeOff.dx;
      const ny = cy + node.y + nodeOff.dy;
      nodes.push({
        ...node,
        x: nx,
        y: ny,
      });
      if (
        node.kind !== "board" &&
        node.kind !== "host" &&
        node.kind !== "task" &&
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
      hiddenBranchCount: raw.hiddenBranchCount,
      isSyntheticHost: raw.isSyntheticHost,
      primaryTopicName: raw.primaryTopicName,
    });

    for (const header of raw.stageHeaders) {
      stageHeaders.push({ ...header, x: cx + header.x, y: cy + header.y });
    }
    for (const zone of raw.sandboxZones) {
      sandboxZones.push({ ...zone, x: cx + zone.x, y: cy + zone.y });
    }
    for (const lane of raw.swimlanes) {
      swimlanes.push({ ...lane, x: cx + lane.x, y: cy + lane.y });
    }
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
    stageHeaders,
    sandboxZones,
    swimlanes,
    visualMode,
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
      hiddenBranches,
      hideableBranches,
    },
  };
}

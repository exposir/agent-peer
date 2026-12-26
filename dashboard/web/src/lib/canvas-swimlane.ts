// [INPUT]: 依赖 ../types 的 TopicSummary、./canvas-geometry 的几何常量与稳定排序工具、./canvas-dag 的阶段/模式/归属解析以及 ./hierarchy 的家族聚合类型
// [OUTPUT]: 导出 layoutSwimlaneCluster 时序泳道簇布局器（按 Root 与分支角色分行、按阶段与时间轴横排节点并投影跨泳道因果连线）
// [POS]: dashboard/web/src/lib 的时序泳道视图布局模块，由 canvas-layout.ts 在 canvasVisualMode 为 swimlane 时调用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import type { TopicSummary } from "../types";
import {
  CLUSTER_PAD_BOTTOM,
  CLUSTER_PAD_TOP,
  CLUSTER_PAD_X,
  STAGE_HEADER_BAND,
  STAGE_HEADER_H,
  SWIMLANE_COL_GAP,
  SWIMLANE_HEADER_W,
  SWIMLANE_LANE_GAP,
  SWIMLANE_LANE_H,
  SWIMLANE_NODE_H,
  SWIMLANE_NODE_W,
  SWIMLANE_TRACK_OFFSET,
  compareStableChildren,
  edgeToneForTopic,
  isActiveFamilyStatus,
  type CanvasEdge,
  type CanvasNode,
  type CanvasStageHeader,
  type CanvasSwimlaneRow,
  type RawClusterLayout,
} from "./canvas-geometry";
import {
  computeTopicStages,
  resolveOwnerTopicName,
  topicSandboxMode,
} from "./canvas-dag";
import { type TopicFamilyRollup, shortChildLabel } from "./hierarchy";

export interface SwimlaneLayoutOptions {
  isSyntheticHost?: boolean;
  primaryTopicName?: string;
}

function roleLabelFor(topic: TopicSummary, isRoot: boolean): string {
  if (isRoot) return "ROOT";
  const mode = topicSandboxMode(topic);
  if (mode === "worktree") return "WORKTREE";
  if (mode === "readonly") return "READONLY";
  return "SHARED";
}

export function layoutSwimlaneCluster(
  root: TopicSummary,
  rollup: TopicFamilyRollup,
  parentOf: Map<string, string>,
  options?: SwimlaneLayoutOptions,
): RawClusterLayout {
  const isSyntheticHost = Boolean(options?.isSyntheticHost);
  const primaryTopicName = options?.primaryTopicName || root.name;
  const descendants = rollup.descendants;
  const tasks = isSyntheticHost ? [] : root.boardSummary?.tasks || [];
  const peerLinks = isSyntheticHost
    ? []
    : (root.boardSummary?.peerLinks || []).filter(
        (link) => Boolean(link && link.fromTopic && link.toTopic),
      );

  const depthOf = new Map<string, number>();
  for (const child of descendants) {
    const pathLen = isSyntheticHost ? 2 : (rollup.paths[child.name]?.length ?? 2);
    depthOf.set(child.name, Math.max(1, pathLen - 1));
  }

  const stageInfo = computeTopicStages(descendants, {
    depthOf,
    clusterId: root.name,
    rootName: root.name,
    root,
    tasks,
  });

  const orderedBranches = [...descendants].sort(compareStableChildren);
  const lanes = [root, ...orderedBranches];
  const laneIndex = new Map<string, number>();
  lanes.forEach((topic, index) => laneIndex.set(topic.name, index));

  const rawStageValues = [...new Set([0, ...stageInfo.stages.values()])].sort(
    (left, right) => left - right,
  );
  const denseStages = new Map<number, number>();
  rawStageValues.forEach((rawStage, index) => denseStages.set(rawStage, index));
  const stageOf = (name: string) =>
    denseStages.get(stageInfo.stages.get(name) ?? 0) ?? 0;
  const maxStage = rawStageValues.length - 1;
  const columnCount = maxStage + 1;
  const hasStageHeaders = maxStage >= 1;
  const headerBand = hasStageHeaders ? STAGE_HEADER_BAND : 0;
  const contentTop = CLUSTER_PAD_TOP + headerBand;

  const trackStartX =
    CLUSTER_PAD_X + SWIMLANE_HEADER_W + SWIMLANE_TRACK_OFFSET;
  const trackWidth =
    columnCount * SWIMLANE_NODE_W +
    Math.max(0, columnCount - 1) * SWIMLANE_COL_GAP +
    SWIMLANE_TRACK_OFFSET;
  const laneWidth = SWIMLANE_HEADER_W + SWIMLANE_TRACK_OFFSET + trackWidth;
  const clusterWidth = CLUSTER_PAD_X * 2 + laneWidth;
  const clusterHeight =
    contentTop +
    lanes.length * SWIMLANE_LANE_H +
    Math.max(0, lanes.length - 1) * SWIMLANE_LANE_GAP +
    CLUSTER_PAD_BOTTOM;

  const laneY = (index: number) =>
    contentTop + index * (SWIMLANE_LANE_H + SWIMLANE_LANE_GAP);

  const swimlanes: CanvasSwimlaneRow[] = [];
  lanes.forEach((topic, index) => {
    const isRoot = index === 0;
    const label = topic.displayTitle || (isRoot ? topic.name : shortChildLabel(topic.name, root.name));
    swimlanes.push({
      id: `lane:${root.name}:${topic.name}`,
      clusterId: root.name,
      topic,
      label,
      roleLabel: roleLabelFor(topic, isRoot),
      x: CLUSTER_PAD_X,
      y: laneY(index),
      width: laneWidth,
      height: SWIMLANE_LANE_H,
    });
  });

  const stageHeaders: CanvasStageHeader[] = [];
  if (hasStageHeaders) {
    for (let stage = 0; stage < columnCount; stage += 1) {
      stageHeaders.push({
        id: `swim-stage:${root.name}:${stage}`,
        clusterId: root.name,
        depth: 0,
        stage,
        label: `阶段 ${stage + 1}`,
        x: trackStartX + stage * (SWIMLANE_NODE_W + SWIMLANE_COL_GAP),
        y: CLUSTER_PAD_TOP,
        width: SWIMLANE_NODE_W,
        height: STAGE_HEADER_H,
      });
    }
  }

  const nodes: CanvasNode[] = [];
  const nodeIds = new Set<string>();
  const nodeById = new Map<string, CanvasNode>();

  const placeNode = (topic: TopicSummary, isRoot: boolean) => {
    const stage = isRoot ? 0 : stageOf(topic.name);
    const index = laneIndex.get(topic.name) ?? 0;
    const x = trackStartX + stage * (SWIMLANE_NODE_W + SWIMLANE_COL_GAP);
    const y = laneY(index) + Math.round((SWIMLANE_LANE_H - SWIMLANE_NODE_H) / 2);
    const routePath = isRoot
      ? [primaryTopicName]
      : isSyntheticHost
        ? [topic.name]
        : rollup.paths[topic.name] || [root.name, topic.name];
    const node: CanvasNode = {
      id: topic.name,
      kind: isRoot ? (isSyntheticHost ? "host" : "root") : "child",
      clusterId: root.name,
      topic,
      rollup: isRoot ? rollup : undefined,
      routePath,
      x,
      y,
      width: SWIMLANE_NODE_W,
      height: SWIMLANE_NODE_H,
      depth: stage,
      stage,
      isSyntheticHost,
      targetTopicName: isRoot ? primaryTopicName : topic.name,
    };
    nodes.push(node);
    nodeIds.add(node.id);
    nodeById.set(node.id, node);
  };

  placeNode(root, true);
  for (const branch of orderedBranches) placeNode(branch, false);

  const edges: CanvasEdge[] = [];
  for (const branch of orderedBranches) {
    const directParent = parentOf.get(branch.name);
    const fromId =
      directParent && nodeIds.has(directParent) ? directParent : root.name;
    const { tone, animated } = edgeToneForTopic(branch);
    edges.push({
      id: `dispatch:${fromId}->${branch.name}`,
      clusterId: root.name,
      fromId,
      toId: branch.name,
      kind: "dispatch",
      tone,
      animated,
    });
  }

  for (const inheritEdge of stageInfo.inheritEdges) {
    if (!nodeIds.has(inheritEdge.fromName) || !nodeIds.has(inheritEdge.toName)) {
      continue;
    }
    edges.push({
      id: `inherit:${inheritEdge.fromName}->${inheritEdge.toName}`,
      clusterId: root.name,
      fromId: inheritEdge.fromName,
      toId: inheritEdge.toName,
      kind: "inherit",
      tone: "blue",
      animated: false,
      dashed: true,
    });
  }

  for (let idx = 0; idx < stageHeaders.length - 1; idx += 1) {
    const from = stageHeaders[idx];
    const to = stageHeaders[idx + 1];
    edges.push({
      id: `stage-flow:${from.id}->${to.id}`,
      clusterId: root.name,
      fromId: from.id,
      toId: to.id,
      kind: "stage-flow",
      tone: "neutral",
      animated: false,
      dashed: true,
    });
  }

  if (peerLinks.length > 0) {
    const candidates = [root, ...descendants];
    const resolveNodeId = (topicName: string): string | null => {
      const raw = String(topicName || "").trim();
      if (!raw) return null;
      if (nodeIds.has(raw)) return raw;
      const resolved = resolveOwnerTopicName(raw, candidates, root.name);
      return resolved && nodeIds.has(resolved) ? resolved : null;
    };
    peerLinks.forEach((link, idx) => {
      const fromId = resolveNodeId(link.fromTopic);
      const toId = resolveNodeId(link.toTopic);
      if (!fromId || !toId || fromId === toId) return;
      const kind = String(link.kind || "peer").trim() || "peer";
      const count = Number.isFinite(link.count) ? Math.max(1, link.count) : 1;
      edges.push({
        id: `peer:${fromId}->${toId}:${kind}:${idx}`,
        clusterId: root.name,
        fromId,
        toId,
        kind: "peer-arc",
        tone: kind === "finding" || kind === "review" ? "blue" : "amber",
        animated: false,
        dashed: true,
        label: count > 1 ? `${kind} · ${count}` : kind,
        count,
      });
    });
  }

  const activeCount =
    (isSyntheticHost ? 0 : isActiveFamilyStatus(root.status) ? 1 : 0) +
    rollup.counts.running +
    rollup.counts.attention +
    rollup.counts.unmerged;

  return {
    id: root.name,
    root,
    rollup,
    width: clusterWidth,
    height: clusterHeight,
    activeCount,
    isLive: isActiveFamilyStatus(rollup.effectiveStatus),
    isSyntheticHost,
    primaryTopicName,
    nodes,
    edges,
    stageHeaders,
    sandboxZones: [],
    swimlanes,
  };
}

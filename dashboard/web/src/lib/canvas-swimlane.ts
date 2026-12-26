// [INPUT]: 依赖 ../types 的 TopicSummary、./canvas-geometry 的几何常量/稳定时间/连线色调、./canvas-dag 的模式与归属解析、./canvas-visibility 的混合簇裁剪以及 ./hierarchy 的家族聚合类型
// [OUTPUT]: 导出 layoutSwimlaneCluster 多轮生命线时序泳道簇布局器（按 Root/分支角色分行、真实轮次时间打包列、同行相邻轮次 lifeline 生命线边与跨泳道 dispatch/inherit/peer 因果连线）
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
  SWIMLANE_PARALLEL_WINDOW_MS,
  SWIMLANE_TRACK_OFFSET,
  compareStableChildren,
  edgeToneForTopic,
  isActiveFamilyStatus,
  stableCreatedMs,
  timestampMs,
  type CanvasEdge,
  type CanvasNode,
  type CanvasStageHeader,
  type CanvasSwimlaneRow,
  type RawClusterLayout,
} from "./canvas-geometry";
import { resolveOwnerTopicName, topicSandboxMode } from "./canvas-dag";
import { computeClusterVisibility } from "./canvas-visibility";
import { type TopicFamilyRollup, shortChildLabel } from "./hierarchy";

export interface SwimlaneLayoutOptions {
  isSyntheticHost?: boolean;
  primaryTopicName?: string;
  hideCompleted?: boolean;
  keepTopicNames?: readonly string[];
}

interface RoundPoint {
  round: number;
  ts: number;
}

interface RoundRecord {
  nodeId: string;
  topic: TopicSummary;
  laneIndex: number;
  round: number;
  ts: number;
  isRoot: boolean;
}

function roleLabelFor(topic: TopicSummary, isRoot: boolean): string {
  if (isRoot) return "ROOT";
  const mode = topicSandboxMode(topic);
  if (mode === "worktree") return "WORKTREE";
  if (mode === "readonly") return "READONLY";
  return "SHARED";
}

function topicRoundPoints(topic: TopicSummary): RoundPoint[] {
  const raw = Array.isArray(topic.roundTimes) ? topic.roundTimes : [];
  if (raw.length > 0) {
    const kept = new Map<number, number>();
    for (const entry of raw) {
      if (!entry || !Number.isFinite(entry.round) || !Number.isFinite(entry.mtimeMs)) {
        continue;
      }
      const round = Math.max(1, Math.trunc(entry.round));
      if (!kept.has(round)) kept.set(round, entry.mtimeMs);
    }
    if (kept.size > 0) {
      return [...kept.entries()]
        .sort((left, right) => left[0] - right[0])
        .map(([round, ts]) => ({ round, ts }));
    }
  }
  const count = Math.max(1, Math.trunc(Number(topic.turns) || 1));
  const created = stableCreatedMs(topic);
  const updated = timestampMs(topic.updatedAt);
  const start = Number.isFinite(created)
    ? created
    : Number.isFinite(updated)
      ? updated
      : 0;
  if (count === 1) return [{ round: 1, ts: start }];
  const end =
    Number.isFinite(updated) && updated > start
      ? updated
      : start + (count - 1) * 1000;
  const step = (end - start) / (count - 1);
  return Array.from({ length: count }, (_, idx) => ({
    round: idx + 1,
    ts: Math.round(start + step * idx),
  }));
}

function roundNodeId(topicName: string, round: number, roundCount: number): string {
  return roundCount === 1 ? topicName : `${topicName}#r${round}`;
}

function pickRoundAtOrBefore(
  records: RoundRecord[],
  limitTs: number,
): RoundRecord | null {
  if (records.length === 0) return null;
  let chosen: RoundRecord | null = null;
  let earliest: RoundRecord = records[0];
  for (const record of records) {
    if (record.ts < earliest.ts) earliest = record;
    if (record.ts <= limitTs && (!chosen || record.ts > chosen.ts)) {
      chosen = record;
    }
  }
  return chosen || earliest;
}

function formatColumnLabel(ms: number): string {
  if (!Number.isFinite(ms)) return "";
  const cst = new Date(ms + 8 * 3600 * 1000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(cst.getUTCMonth() + 1)}-${pad(cst.getUTCDate())} ${pad(
    cst.getUTCHours(),
  )}:${pad(cst.getUTCMinutes())}`;
}

export function layoutSwimlaneCluster(
  root: TopicSummary,
  rollup: TopicFamilyRollup,
  parentOf: Map<string, string>,
  options?: SwimlaneLayoutOptions,
): RawClusterLayout {
  const isSyntheticHost = Boolean(options?.isSyntheticHost);
  const primaryTopicName = options?.primaryTopicName || root.name;
  const fullDescendants = rollup.descendants;
  const visibility = computeClusterVisibility({
    root,
    descendants: fullDescendants,
    tasks: isSyntheticHost ? [] : root.boardSummary?.tasks || [],
    parentOf,
    hideCompleted: options?.hideCompleted,
    keepTopicNames: options?.keepTopicNames,
  });
  const descendants = visibility.descendants;
  const peerLinks = isSyntheticHost
    ? []
    : (root.boardSummary?.peerLinks || []).filter(
        (link) => Boolean(link && link.fromTopic && link.toTopic),
      );

  const orderedBranches = [...descendants].sort(compareStableChildren);
  const lanes = [root, ...orderedBranches];
  const laneIndex = new Map<string, number>();
  lanes.forEach((topic, index) => laneIndex.set(topic.name, index));

  const recordsByTopic = new Map<string, RoundRecord[]>();
  const allRecords: RoundRecord[] = [];
  lanes.forEach((topic, index) => {
    const isRoot = index === 0;
    const points = topicRoundPoints(topic);
    const records: RoundRecord[] = points.map((point) => ({
      nodeId: roundNodeId(topic.name, point.round, points.length),
      topic,
      laneIndex: index,
      round: point.round,
      ts: point.ts,
      isRoot,
    }));
    recordsByTopic.set(topic.name, records);
    allRecords.push(...records);
  });

  const chronological = [...allRecords].sort((left, right) => {
    if (left.ts !== right.ts) return left.ts - right.ts;
    if (left.laneIndex !== right.laneIndex) return left.laneIndex - right.laneIndex;
    return left.round - right.round;
  });
  const columnByNodeId = new Map<string, number>();
  const lastColumnInLane = new Map<number, number>();
  let currentColumn = 0;
  let columnAnchorTs = chronological[0]?.ts ?? 0;
  chronological.forEach((record, index) => {
    if (index === 0) {
      currentColumn = 0;
      columnAnchorTs = record.ts;
    } else {
      const minAllowed = (lastColumnInLane.get(record.laneIndex) ?? -1) + 1;
      const parallel =
        Math.abs(record.ts - columnAnchorTs) <= SWIMLANE_PARALLEL_WINDOW_MS;
      if (!parallel) {
        currentColumn = Math.max(currentColumn + 1, minAllowed);
        columnAnchorTs = record.ts;
      } else if (minAllowed > currentColumn) {
        currentColumn = minAllowed;
        columnAnchorTs = record.ts;
      }
    }
    columnByNodeId.set(record.nodeId, currentColumn);
    lastColumnInLane.set(record.laneIndex, currentColumn);
  });

  const columnCount = Math.max(1, currentColumn + 1);
  const columnTimes = new Map<number, number>();
  for (const record of allRecords) {
    const column = columnByNodeId.get(record.nodeId) ?? 0;
    const existing = columnTimes.get(column);
    if (existing === undefined || record.ts < existing) {
      columnTimes.set(column, record.ts);
    }
  }

  const hasTimeHeaders = columnCount >= 2;
  const headerBand = hasTimeHeaders ? STAGE_HEADER_BAND : 0;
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
    const label =
      topic.displayTitle ||
      (isRoot ? topic.name : shortChildLabel(topic.name, root.name));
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
  if (hasTimeHeaders) {
    for (let column = 0; column < columnCount; column += 1) {
      stageHeaders.push({
        id: `swim-time:${root.name}:${column}`,
        clusterId: root.name,
        depth: 0,
        stage: column,
        label: formatColumnLabel(columnTimes.get(column) ?? Number.NaN),
        x: trackStartX + column * (SWIMLANE_NODE_W + SWIMLANE_COL_GAP),
        y: CLUSTER_PAD_TOP,
        width: SWIMLANE_NODE_W,
        height: STAGE_HEADER_H,
      });
    }
  }

  const nodes: CanvasNode[] = [];
  const nodeIds = new Set<string>();
  for (const record of allRecords) {
    const topic = record.topic;
    const column = columnByNodeId.get(record.nodeId) ?? 0;
    const x = trackStartX + column * (SWIMLANE_NODE_W + SWIMLANE_COL_GAP);
    const y =
      laneY(record.laneIndex) +
      Math.round((SWIMLANE_LANE_H - SWIMLANE_NODE_H) / 2);
    const routePath = record.isRoot
      ? [primaryTopicName]
      : isSyntheticHost
        ? [topic.name]
        : rollup.paths[topic.name] || [root.name, topic.name];
    nodes.push({
      id: record.nodeId,
      kind: record.isRoot ? (isSyntheticHost ? "host" : "root") : "child",
      clusterId: root.name,
      topic,
      rollup: record.isRoot ? rollup : undefined,
      routePath,
      x,
      y,
      width: SWIMLANE_NODE_W,
      height: SWIMLANE_NODE_H,
      depth: column,
      stage: column,
      roundIndex: record.round,
      isSyntheticHost,
      targetTopicName: record.isRoot ? primaryTopicName : topic.name,
    });
    nodeIds.add(record.nodeId);
  }

  const edges: CanvasEdge[] = [];
  for (const topic of lanes) {
    const records = recordsByTopic.get(topic.name) || [];
    for (let idx = 0; idx < records.length - 1; idx += 1) {
      edges.push({
        id: `lifeline:${records[idx].nodeId}->${records[idx + 1].nodeId}`,
        clusterId: root.name,
        fromId: records[idx].nodeId,
        toId: records[idx + 1].nodeId,
        kind: "lifeline",
        tone: "neutral",
        animated: false,
        dashed: true,
        label: "idle",
      });
    }
  }

  for (const branch of orderedBranches) {
    const records = recordsByTopic.get(branch.name) || [];
    if (records.length === 0) continue;
    const first = records[0];
    const directParent = parentOf.get(branch.name);
    const parentName =
      directParent && recordsByTopic.has(directParent)
        ? directParent
        : root.name;
    const parentRecords = recordsByTopic.get(parentName) || [];
    const spawner = pickRoundAtOrBefore(parentRecords, first.ts + 1000);
    if (!spawner) continue;
    const { tone, animated } = edgeToneForTopic(branch);
    edges.push({
      id: `dispatch:${spawner.nodeId}->${first.nodeId}`,
      clusterId: root.name,
      fromId: spawner.nodeId,
      toId: first.nodeId,
      kind: "dispatch",
      tone,
      animated,
    });
  }

  for (const branch of orderedBranches) {
    const fromName = String(branch.inheritFrom ?? "").trim();
    if (!fromName || fromName === branch.name) continue;
    const sourceRecords = recordsByTopic.get(fromName);
    const targetRecords = recordsByTopic.get(branch.name);
    if (!sourceRecords || !targetRecords || targetRecords.length === 0) continue;
    const source = pickRoundAtOrBefore(sourceRecords, targetRecords[0].ts + 1000);
    if (!source) continue;
    edges.push({
      id: `inherit:${source.nodeId}->${targetRecords[0].nodeId}`,
      clusterId: root.name,
      fromId: source.nodeId,
      toId: targetRecords[0].nodeId,
      kind: "inherit",
      tone: "blue",
      animated: false,
      dashed: true,
    });
  }

  if (peerLinks.length > 0) {
    const candidates = [root, ...fullDescendants];
    const resolveTopicName = (topicName: string): string | null => {
      const raw = String(topicName || "").trim();
      if (!raw) return null;
      if (recordsByTopic.has(raw)) return raw;
      const resolved = resolveOwnerTopicName(raw, candidates, root.name);
      return resolved && recordsByTopic.has(resolved) ? resolved : null;
    };
    peerLinks.forEach((link, idx) => {
      const fromName = resolveTopicName(link.fromTopic);
      const toName = resolveTopicName(link.toTopic);
      if (!fromName || !toName || fromName === toName) return;
      const fromRecords = recordsByTopic.get(fromName) || [];
      const toRecords = recordsByTopic.get(toName) || [];
      if (fromRecords.length === 0 || toRecords.length === 0) return;
      const source = fromRecords[fromRecords.length - 1];
      const target =
        toRecords.find((record) => record.round === source.round) ||
        toRecords[toRecords.length - 1];
      if (!nodeIds.has(source.nodeId) || !nodeIds.has(target.nodeId)) return;
      const kind = String(link.kind || "peer").trim() || "peer";
      const count = Number.isFinite(link.count) ? Math.max(1, link.count) : 1;
      edges.push({
        id: `peer:${source.nodeId}->${target.nodeId}:${kind}:${idx}`,
        clusterId: root.name,
        fromId: source.nodeId,
        toId: target.nodeId,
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
    hiddenBranchCount: visibility.hiddenBranchCount,
    hideableBranchCount: visibility.hideableBranchCount,
    isSyntheticHost,
    primaryTopicName,
    nodes,
    edges,
    stageHeaders,
    sandboxZones: [],
    swimlanes,
  };
}

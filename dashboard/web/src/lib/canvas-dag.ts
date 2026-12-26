// [INPUT]: 依赖 ../types 的 BoardTaskBrief/TopicSummary、./canvas-geometry 的几何常量与类型、./canvas-dag-model 的阶段/任务/模式纯函数、./canvas-visibility 的混合簇裁剪以及 ./hierarchy 的家族聚合类型
// [OUTPUT]: 导出 computeTaskRanks、computeTopicStages、resolveOwnerTopicName、topicSandboxMode、topicModeChip、taskStatusTone 与 layoutDagCluster 空间拓扑簇布局器（支持 hideCompleted/keepTopicNames 裁剪）
// [POS]: dashboard/web/src/lib 的空间拓扑布局核心，按显式因果阶段投影结构列、沙盒域框、任务池 DAG 节点与互评弧线，由 canvas-layout.ts 调用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import type { BoardTaskBrief, TopicSummary } from "../types";
import {
  BOARD_H,
  BOARD_W,
  CHILD_H,
  CHILD_W,
  CLUSTER_PAD_BOTTOM,
  CLUSTER_PAD_TOP,
  CLUSTER_PAD_X,
  COL_GAP,
  MAX_SINGLE_COL_CHILDREN,
  ROOT_H,
  ROOT_W,
  ROW_GAP,
  STAGE_HEADER_BAND,
  STAGE_HEADER_H,
  SUBCOL_GAP,
  TASK_COL_GAP,
  TASK_H,
  TASK_ROW_GAP,
  TASK_W,
  ZONE_PAD_BOTTOM,
  ZONE_PAD_TOP,
  ZONE_PAD_X,
  compareStableChildren,
  edgeToneForTopic,
  isActiveFamilyStatus,
  type CanvasEdge,
  type CanvasNode,
  type CanvasSandboxZone,
  type CanvasStageHeader,
  type CanvasSwimlaneRow,
  type RawClusterLayout,
} from "./canvas-geometry";
import {
  computeTaskRanks,
  computeTopicStages,
  resolveOwnerTopicName,
  taskStatusTone,
  topicSandboxMode,
} from "./canvas-dag-model";
import { computeClusterVisibility } from "./canvas-visibility";
import type { TopicFamilyRollup } from "./hierarchy";

export {
  TASK_H,
  TASK_W,
  peerArcPath,
  type CanvasSandboxZone,
  type CanvasStageHeader,
  type CanvasSwimlaneRow,
} from "./canvas-geometry";

export {
  computeTaskRanks,
  computeTopicStages,
  resolveOwnerTopicName,
  taskStatusTone,
  topicModeChip,
  topicSandboxMode,
  type CanvasEdgeTone,
  type TopicModeChip,
  type TopicStageComputation,
  type TopicStageOptions,
} from "./canvas-dag-model";


interface AgentColumnSpec {
  depth: number;
  stage: number;
  items: TopicSummary[];
  subCols: number;
  rowsPerCol: number;
  width: number;
  height: number;
  nodes: CanvasNode[];
}

interface TaskColumnSpec {
  rank: number;
  items: BoardTaskBrief[];
  height: number;
}

function zoneLabel(mode: "worktree" | "readonly"): string {
  return mode === "worktree" ? "WORKTREE 隔离写域" : "READONLY 只读域";
}

function buildStageZones(
  clusterId: string,
  col: AgentColumnSpec,
): CanvasSandboxZone[] {
  const bySubCol = new Map<number, CanvasNode[]>();
  for (const node of col.nodes) {
    const bucket = bySubCol.get(node.x);
    if (bucket) bucket.push(node);
    else bySubCol.set(node.x, [node]);
  }
  const zones: CanvasSandboxZone[] = [];

  for (const subColX of [...bySubCol.keys()].sort((a, b) => a - b)) {
    const ordered = [...bySubCol.get(subColX)!].sort((left, right) => left.y - right.y);
    let runMode: "worktree" | "readonly" | null = null;
    let runNodes: CanvasNode[] = [];

    const flush = () => {
      if (!runMode || runNodes.length < 2) {
        runMode = null;
        runNodes = [];
        return;
      }
      let minX = Number.POSITIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      for (const node of runNodes) {
        minX = Math.min(minX, node.x - ZONE_PAD_X);
        minY = Math.min(minY, node.y - ZONE_PAD_TOP);
        maxX = Math.max(maxX, node.x + node.width + ZONE_PAD_X);
        maxY = Math.max(maxY, node.y + node.height + ZONE_PAD_BOTTOM);
      }
      zones.push({
        id: `zone:${clusterId}:d${col.depth}:s${col.stage}:${runMode}:${zones.length}`,
        clusterId,
        depth: col.depth,
        stage: col.stage,
        mode: runMode,
        label: zoneLabel(runMode),
        x: minX,
        y: minY,
        width: maxX - minX,
        height: maxY - minY,
      });
      runMode = null;
      runNodes = [];
    };

    for (const node of ordered) {
      const mode = topicSandboxMode(node.topic);
      if (mode === "worktree" || mode === "readonly") {
        if (runMode === mode) {
          runNodes.push(node);
        } else {
          flush();
          runMode = mode;
          runNodes = [node];
        }
      } else {
        flush();
      }
    }
    flush();
  }
  return zones;
}

export interface DagLayoutOptions {
  isSyntheticHost?: boolean;
  primaryTopicName?: string;
  hideCompleted?: boolean;
  keepTopicNames?: readonly string[];
}

export function layoutDagCluster(
  root: TopicSummary,
  rollup: TopicFamilyRollup,
  parentOf: Map<string, string>,
  options?: DagLayoutOptions,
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
  const tasks: BoardTaskBrief[] = visibility.tasks;
  const peerLinks = isSyntheticHost
    ? []
    : (root.boardSummary?.peerLinks || []).filter(
        (link) => Boolean(link && link.fromTopic && link.toTopic),
      );
  const hasBoardHub =
    !isSyntheticHost &&
    Boolean(
      root.hasBoard ||
        root.boardSummary?.posts ||
        root.boardSummary?.tasksTotal ||
        fullDescendants.length > 0 ||
        tasks.length > 0 ||
        peerLinks.length > 0,
    );

  const depthOf = new Map<string, number>();
  const byDepth = new Map<number, TopicSummary[]>();
  let maxDepth = 0;
  for (const child of descendants) {
    const pathLen = isSyntheticHost ? 2 : (rollup.paths[child.name]?.length ?? 2);
    const depth = Math.max(1, pathLen - 1);
    if (depth > maxDepth) maxDepth = depth;
    depthOf.set(child.name, depth);
    const bucket = byDepth.get(depth);
    if (bucket) bucket.push(child);
    else byDepth.set(depth, [child]);
  }

  const stageInfo = computeTopicStages(descendants, {
    depthOf,
    clusterId: root.name,
    rootName: root.name,
    root,
    tasks,
  });

  const agentCols: AgentColumnSpec[] = [];
  const layerHasStages = new Set<number>();
  for (let depth = 1; depth <= maxDepth; depth += 1) {
    const items = byDepth.get(depth) || [];
    if (items.length === 0) continue;
    const byStage = new Map<number, TopicSummary[]>();
    for (const item of items) {
      const stage = stageInfo.stages.get(item.name) ?? 0;
      const bucket = byStage.get(stage);
      if (bucket) bucket.push(item);
      else byStage.set(stage, [item]);
    }
    const stageKeys = [...byStage.keys()].sort((left, right) => left - right);
    if (stageKeys.length >= 2) layerHasStages.add(depth);
    const denseStages = new Map<number, number>();
    stageKeys.forEach((rawStage, index) => denseStages.set(rawStage, index));
    for (const rawStage of stageKeys) {
      const stage = denseStages.get(rawStage) ?? 0;
      const stageItems = [...byStage.get(rawStage)!].sort(compareStableChildren);
      const subCols =
        stageItems.length > MAX_SINGLE_COL_CHILDREN
          ? Math.min(3, Math.ceil(stageItems.length / MAX_SINGLE_COL_CHILDREN))
          : 1;
      const rowsPerCol = Math.ceil(stageItems.length / subCols);
      const width = subCols * CHILD_W + (subCols - 1) * SUBCOL_GAP;
      const height =
        rowsPerCol * CHILD_H + Math.max(0, rowsPerCol - 1) * ROW_GAP;
      agentCols.push({
        depth,
        stage,
        items: stageItems,
        subCols,
        rowsPerCol,
        width,
        height,
        nodes: [],
      });
    }
  }

  const taskRanks = computeTaskRanks(tasks);
  const tasksByRank = new Map<number, BoardTaskBrief[]>();
  for (const task of tasks) {
    const rank = taskRanks.get(task.id) ?? 0;
    const bucket = tasksByRank.get(rank);
    if (bucket) bucket.push(task);
    else tasksByRank.set(rank, [task]);
  }
  const taskCols: TaskColumnSpec[] = [];
  for (const rank of [...tasksByRank.keys()].sort((left, right) => left - right)) {
    const items = [...tasksByRank.get(rank)!].sort((left, right) => left.id - right.id);
    const height =
      items.length * TASK_H + Math.max(0, items.length - 1) * TASK_ROW_GAP;
    taskCols.push({ rank, items, height });
  }
  const MAX_TASK_COLS_PER_BAND = 6;
  const TASK_BAND_GAP = 24;
  const taskBands: Array<{
    cols: TaskColumnSpec[];
    width: number;
    height: number;
  }> = [];
  for (let i = 0; i < taskCols.length; i += MAX_TASK_COLS_PER_BAND) {
    const cols = taskCols.slice(i, i + MAX_TASK_COLS_PER_BAND);
    const width =
      cols.length * TASK_W + Math.max(0, cols.length - 1) * TASK_COL_GAP;
    const height = Math.max(...cols.map((col) => col.height));
    taskBands.push({ cols, width, height });
  }
  const taskAreaWidth =
    taskBands.length > 0
      ? Math.max(...taskBands.map((band) => band.width))
      : 0;
  const taskAreaHeight =
    taskBands.length > 0
      ? taskBands.reduce((sum, band) => sum + band.height, 0) +
        Math.max(0, taskBands.length - 1) * TASK_BAND_GAP
      : 0;

  const hasStageHeaders = layerHasStages.size > 0;
  const headerBand = hasStageHeaders ? STAGE_HEADER_BAND : 0;
  const contentHeight = Math.max(
    ROOT_H,
    hasBoardHub ? BOARD_H : 0,
    ...agentCols.map((col) => col.height),
    taskAreaHeight,
  );
  const contentTop = CLUSTER_PAD_TOP + headerBand;

  const nodes: CanvasNode[] = [];
  const edges: CanvasEdge[] = [];
  const stageHeaders: CanvasStageHeader[] = [];
  const sandboxZones: CanvasSandboxZone[] = [];
  const headersByDepth = new Map<number, CanvasStageHeader[]>();

  const rootX = CLUSTER_PAD_X;
  const rootY = contentTop + Math.round((contentHeight - ROOT_H) / 2);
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
    stage: 0,
    isSyntheticHost,
    targetTopicName: primaryTopicName,
  });

  let cursorX = rootX + ROOT_W;
  const nodeIds = new Set<string>([root.name]);
  const childrenCountInCluster = new Map<string, number>();

  const columnsByDepth = new Map<number, AgentColumnSpec[]>();
  for (const col of agentCols) {
    const bucket = columnsByDepth.get(col.depth);
    if (bucket) bucket.push(col);
    else columnsByDepth.set(col.depth, [col]);
  }

  for (let depth = 1; depth <= maxDepth; depth += 1) {
    const cols = columnsByDepth.get(depth) || [];
    for (let colIdx = 0; colIdx < cols.length; colIdx += 1) {
      const col = cols[colIdx];
      cursorX += COL_GAP;
      const startY =
        contentTop + Math.round((contentHeight - col.height) / 2);
      if (layerHasStages.has(depth)) {
        const header: CanvasStageHeader = {
          id: `stage:${root.name}:d${depth}:s${col.stage}`,
          clusterId: root.name,
          depth,
          stage: col.stage,
          label: `阶段 ${col.stage + 1}`,
          x: cursorX,
          y: CLUSTER_PAD_TOP,
          width: col.width,
          height: STAGE_HEADER_H,
        };
        stageHeaders.push(header);
        const bucket = headersByDepth.get(depth);
        if (bucket) bucket.push(header);
        else headersByDepth.set(depth, [header]);
      }

      col.items.forEach((child, idx) => {
        const colIdxInStage = Math.floor(idx / col.rowsPerCol);
        const rowIdx = idx % col.rowsPerCol;
        const x = cursorX + colIdxInStage * (CHILD_W + SUBCOL_GAP);
        const y = startY + rowIdx * (CHILD_H + ROW_GAP);
        const routePath = isSyntheticHost
          ? [child.name]
          : rollup.paths[child.name] || [root.name, child.name];
        const node: CanvasNode = {
          id: child.name,
          kind: "child",
          clusterId: root.name,
          topic: child,
          routePath,
          x,
          y,
          width: CHILD_W,
          height: CHILD_H,
          depth,
          stage: col.stage,
          isSyntheticHost,
          targetTopicName: child.name,
        };
        nodes.push(node);
        col.nodes.push(node);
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
      cursorX += col.width;
    }
  }

  for (const headers of headersByDepth.values()) {
    for (let idx = 0; idx < headers.length - 1; idx += 1) {
      const from = headers[idx];
      const to = headers[idx + 1];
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
  }

  for (const inheritEdge of stageInfo.inheritEdges) {
    if (!nodeIds.has(inheritEdge.fromName) || !nodeIds.has(inheritEdge.toName)) {
      continue;
    }
    const target = nodes.find((node) => node.id === inheritEdge.toName);
    if (!target) continue;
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

  for (const col of agentCols) {
    sandboxZones.push(...buildStageZones(root.name, col));
  }

  const taskNodeIds = new Set<string>();
  if (taskBands.length > 0) {
    cursorX += COL_GAP;
    const taskAreaX = cursorX;
    let bandY = contentTop + Math.round((contentHeight - taskAreaHeight) / 2);
    for (const band of taskBands) {
      let colX = taskAreaX;
      for (const taskCol of band.cols) {
        const startY =
          bandY + Math.round((band.height - taskCol.height) / 2);
        taskCol.items.forEach((task, idx) => {
          const nodeId = `task:${root.name}:${task.id}`;
          const y = startY + idx * (TASK_H + TASK_ROW_GAP);
          nodes.push({
            id: nodeId,
            kind: "task",
            clusterId: root.name,
            topic: root,
            rollup,
            routePath: [root.name],
            x: colX,
            y,
            width: TASK_W,
            height: TASK_H,
            depth: maxDepth + 1 + taskCol.rank,
            stage: taskCol.rank,
            task,
          });
          taskNodeIds.add(nodeId);
        });
        colX += TASK_W + TASK_COL_GAP;
      }
      bandY += band.height + TASK_BAND_GAP;
    }
    cursorX += taskAreaWidth;

    const candidates = [root, ...fullDescendants];
    for (const task of tasks) {
      const nodeId = `task:${root.name}:${task.id}`;
      const ownerName = resolveOwnerTopicName(task.owner, candidates, root.name);
      if (ownerName && nodeIds.has(ownerName)) {
        edges.push({
          id: `task-owner:${ownerName}->${nodeId}`,
          clusterId: root.name,
          fromId: ownerName,
          toId: nodeId,
          kind: "task-owner",
          tone: taskStatusTone(task.status),
          animated:
            taskStatusTone(task.status) === "blue" && !isSyntheticHost,
          dashed: false,
        });
      }
      for (const depId of task.dependsOn || []) {
        const depNodeId = `task:${root.name}:${depId}`;
        if (depNodeId === nodeId || !taskNodeIds.has(depNodeId)) continue;
        edges.push({
          id: `task-dep:${depNodeId}->${nodeId}`,
          clusterId: root.name,
          fromId: depNodeId,
          toId: nodeId,
          kind: "task-dep",
          tone: taskStatusTone(task.status),
          animated: false,
          dashed: true,
        });
      }
    }
  }

  if (hasBoardHub) {
    cursorX += COL_GAP;
    const boardId = `board:${root.name}`;
    const boardY = contentTop + Math.round((contentHeight - BOARD_H) / 2);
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
      depth: maxDepth + 1 + taskCols.length,
    });

    const converged = Boolean(root.boardSummary?.converged);
    if (tasks.length > 0) {
      const upstream = new Set<number>();
      for (const task of tasks) {
        for (const depId of task.dependsOn || []) {
          if (tasks.some((candidate) => candidate.id === depId)) {
            upstream.add(depId);
          }
        }
      }
      const sinks = tasks.filter((task) => !upstream.has(task.id));
      const sources = sinks.length > 0 ? sinks : tasks;
      for (const task of sources) {
        const tone = taskStatusTone(task.status);
        edges.push({
          id: `board:task:${root.name}:${task.id}->${boardId}`,
          clusterId: root.name,
          fromId: `task:${root.name}:${task.id}`,
          toId: boardId,
          kind: "board",
          tone: converged ? "green" : tone === "neutral" ? "amber" : tone,
          animated: false,
          dashed: true,
        });
      }
    } else {
      const sources =
        descendants.length > 0
          ? descendants.filter((child) => !childrenCountInCluster.get(child.name))
          : [root];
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
    }
    cursorX += BOARD_W;
  }

  if (peerLinks.length > 0) {
    const candidates = [root, ...fullDescendants];
    const resolveNodeId = (topicName: string): string | null => {
      const raw = String(topicName || "").trim();
      if (!raw) return null;
      if (nodeIds.has(raw)) return raw;
      const resolved = resolveOwnerTopicName(raw, candidates, root.name);
      if (resolved && nodeIds.has(resolved)) return resolved;
      return null;
    };
    peerLinks.forEach((link, idx) => {
      const fromId = resolveNodeId(link.fromTopic);
      const toId = resolveNodeId(link.toTopic);
      if (!fromId || !toId || fromId === toId) return;
      const kind = String(link.kind || "peer").trim() || "peer";
      const count = Number.isFinite(link.count) ? Math.max(1, link.count) : 1;
      const label = count > 1 ? `${kind} · ${count}` : kind;
      edges.push({
        id: `peer:${fromId}->${toId}:${kind}:${idx}`,
        clusterId: root.name,
        fromId,
        toId,
        kind: "peer-arc",
        tone: kind === "finding" || kind === "review" ? "blue" : "amber",
        animated: false,
        dashed: true,
        label,
        count,
      });
    });
  }

  const width = cursorX + CLUSTER_PAD_X;
  const height = contentTop + contentHeight + CLUSTER_PAD_BOTTOM;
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
    hiddenBranchCount: visibility.hiddenBranchCount,
    hideableBranchCount: visibility.hideableBranchCount,
    isSyntheticHost,
    primaryTopicName,
    nodes,
    edges,
    stageHeaders,
    sandboxZones,
    swimlanes: [] as CanvasSwimlaneRow[],
  };
}

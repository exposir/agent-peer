// [INPUT]: 依赖 ../types 的编排节点/边/负载类型与 ../components/ui/primitives 的 BadgeTone
// [OUTPUT]: 导出 STAGE_ORDER、BOARD_KIND_FILTERS、buildTopology 拓扑坐标计算器、timelineWindow 与作者归属解析器
// [POS]: dashboard/web/src/lib 的编排流拓扑布局与时间窗纯函数层，供 FlowView 及子组件共享
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import type { BadgeTone } from "../components/ui/primitives";
import type {
  OrchestrationEdge,
  OrchestrationMode,
  OrchestrationNode,
  OrchestrationPayload,
  OrchestrationStageKey,
} from "../types";

export const STAGE_ORDER: OrchestrationStageKey[] = [
  "dispatch",
  "execute",
  "board",
  "converge",
];

export const STAGE_LABELS: Record<OrchestrationStageKey, string> = {
  dispatch: "派发 Dispatch",
  execute: "并行执行 Execute",
  board: "黑板/验证 Board",
  converge: "收口 Converge",
};

export const BOARD_KIND_FILTERS = [
  { id: "all", label: "全部" },
  { id: "finding", label: "finding" },
  { id: "critique", label: "critique" },
  { id: "verify", label: "verify" },
  { id: "converge", label: "converge" },
] as const;

export type BoardKindFilter = (typeof BOARD_KIND_FILTERS)[number]["id"];

export const TASK_STATUS_TONE: Record<string, BadgeTone> = {
  open: "neutral",
  claimed: "amber",
  doing: "amber",
  proved: "green",
  done: "green",
  refuted: "red",
  failed: "red",
  split: "neutral",
};

export function modeTone(mode: OrchestrationMode): BadgeTone {
  switch (mode) {
    case "discuss_async":
      return "blue";
    case "discuss":
      return "blue";
    case "spawn":
      return "green";
    case "fork":
      return "amber";
    case "plan":
      return "neutral";
    default:
      return "neutral";
  }
}

export function postKindTone(kind: string): BadgeTone {
  const value = String(kind || "").toLowerCase();
  if (value === "finding") return "green";
  if (value === "critique") return "amber";
  if (value === "verify") return "blue";
  if (value === "converge") return "green";
  return "neutral";
}

export function resolveAuthorNode(
  author: string | null | undefined,
  nodes: OrchestrationNode[],
  preferredTopic?: string | null,
) {
  const topic = String(preferredTopic || "").trim();
  if (topic) {
    const byTopic = nodes.find((node) => node.name === topic);
    if (byTopic) return byTopic.name;
  }
  const text = String(author || "").trim();
  if (!text) return null;
  const byName = nodes.find((node) => node.name === text);
  if (byName) return byName.name;
  const byAgent = nodes.find((node) => node.agent === text);
  if (byAgent) return byAgent.name;
  return null;
}

export interface GraphPoint {
  x: number;
  y: number;
}

export interface GraphBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface RenderedEdge {
  id: string;
  kind: OrchestrationEdge["kind"];
  d: string;
  active: boolean;
}

export interface TopologyModel {
  rootNode: OrchestrationNode | null;
  branchNodes: OrchestrationNode[];
  rootBox: GraphBox;
  branchBoxes: Map<string, GraphBox>;
  boardBox: GraphBox | null;
  convergeBox: GraphBox;
  canvasHeight: number;
  compact: boolean;
  hasBoard: boolean;
  edges: RenderedEdge[];
}

const GRAPH_PAD_Y = 16;
const GRAPH_GAP = 8;
const ROOT_X = 0;
const ROOT_W = 185;
const ROOT_H = 110;
export const BRANCH_X = 220;
export const BRANCH_W = 410;
export const BOARD_X = 665;
export const BOARD_W = 160;
const BOARD_H = 112;
const CONVERGE_H = 112;
const NODE_H = 108;
const COMPACT_NODE_H = 88;

function isBoardRef(name: string, known: Set<string>) {
  if (known.has(name)) return false;
  const value = name.toLowerCase();
  return (
    value === "board" ||
    value === "board.db" ||
    value === "blackboard" ||
    value === "共享黑板"
  );
}

function isConvergeRef(name: string, known: Set<string>) {
  if (known.has(name)) return false;
  const value = name.toLowerCase();
  return (
    value === "converge" ||
    value === "convergence" ||
    value === "merge" ||
    value === "收口"
  );
}

export function bezierPath(start: GraphPoint, end: GraphPoint, vertical = false) {
  if (vertical) {
    const dy = Math.max(18, Math.abs(end.y - start.y) * 0.45);
    return `M ${start.x} ${start.y} C ${start.x} ${start.y + dy}, ${end.x} ${end.y - dy}, ${end.x} ${end.y}`;
  }
  const dx = Math.max(20, Math.abs(end.x - start.x) * 0.45);
  const direction = end.x >= start.x ? 1 : -1;
  return `M ${start.x} ${start.y} C ${start.x + dx * direction} ${start.y}, ${end.x - dx * direction} ${end.y}, ${end.x} ${end.y}`;
}

export function buildTopology(data: OrchestrationPayload): TopologyModel {
  const nodes = data.nodes || [];
  const rootNode =
    nodes.find((node) => node.role === "root") ||
    nodes.find((node) => node.name === data.rootTopic) ||
    nodes[0] ||
    null;
  const branchNodes = nodes.filter((node) => node !== rootNode);
  const hasBoard =
    (data.board?.posts?.length || 0) > 0 ||
    (data.board?.tasks?.length || 0) > 0;

  const compact = branchNodes.length > 6;
  const columns = compact ? 2 : 1;
  const cardH = compact ? COMPACT_NODE_H : NODE_H;
  const rows = Math.max(1, Math.ceil(branchNodes.length / columns));
  const branchGridH =
    branchNodes.length > 0
      ? rows * cardH + (rows - 1) * GRAPH_GAP
      : 0;
  const boardH = hasBoard ? BOARD_H : 0;
  const contentH = Math.max(ROOT_H, branchGridH, boardH, CONVERGE_H);
  const canvasHeight = contentH + GRAPH_PAD_Y * 2;
  const midY = canvasHeight / 2;

  const rootBox: GraphBox = {
    x: ROOT_X,
    y: midY - ROOT_H / 2,
    w: ROOT_W,
    h: ROOT_H,
  };

  const branchBoxes = new Map<string, GraphBox>();
  const branchStartY = (canvasHeight - branchGridH) / 2;
  branchNodes.forEach((node, index) => {
    const row = Math.floor(index / columns);
    const col = index % columns;
    const boxW = columns === 1 ? 390 : 200;
    const x = columns === 1 ? 230 : BRANCH_X + col * 210;
    branchBoxes.set(node.name, {
      x,
      y: branchStartY + row * (cardH + GRAPH_GAP),
      w: boxW,
      h: cardH,
    });
  });

  const boardBox: GraphBox | null = hasBoard
    ? {
        x: BOARD_X,
        y: midY - BOARD_H / 2,
        w: BOARD_W,
        h: BOARD_H,
      }
    : null;

  const convergeBox: GraphBox = hasBoard
    ? {
        x: 860,
        y: midY - CONVERGE_H / 2,
        w: 140,
        h: CONVERGE_H,
      }
    : {
        x: 700,
        y: midY - CONVERGE_H / 2,
        w: 220,
        h: CONVERGE_H,
      };

  const knownNames = new Set(nodes.map((node) => node.name));
  const rootName = rootNode?.name || data.rootTopic;
  const boardLeft: GraphPoint | null = boardBox
    ? { x: boardBox.x, y: midY }
    : null;
  const boardRight: GraphPoint | null = boardBox
    ? { x: boardBox.x + boardBox.w, y: midY }
    : null;
  const convergeLeft: GraphPoint = { x: convergeBox.x, y: midY };
  const rootLeft: GraphPoint = { x: rootBox.x, y: midY };
  const rootRight: GraphPoint = { x: rootBox.x + rootBox.w, y: midY };

  function boxFor(name: string): GraphBox | null {
    if (rootNode && name === rootNode.name) return rootBox;
    if (name === data.rootTopic) return rootBox;
    const branch = branchBoxes.get(name);
    if (branch) return branch;
    if (isBoardRef(name, knownNames)) return boardBox;
    if (isConvergeRef(name, knownNames)) return convergeBox;
    return null;
  }

  function anchorRight(name: string): GraphPoint | null {
    const box = boxFor(name);
    if (!box) return null;
    return { x: box.x + box.w, y: box.y + box.h / 2 };
  }

  function anchorLeft(name: string): GraphPoint | null {
    const box = boxFor(name);
    if (!box) return null;
    return { x: box.x, y: box.y + box.h / 2 };
  }

  const rawEdges: OrchestrationEdge[] = [...(data.edges || [])].filter(Boolean);
  const providedKinds = new Set(rawEdges.map((edge) => edge.kind));
  const dispatched = new Set(
    rawEdges
      .filter((edge) => edge.kind === "dispatch")
      .map((edge) => edge.to),
  );

  if (!providedKinds.has("dispatch") || branchNodes.length > 0) {
    for (const branch of branchNodes) {
      if (dispatched.has(branch.name)) continue;
      rawEdges.push({
        id: `dispatch:${rootName}->${branch.name}`,
        from: rootName,
        to: branch.name,
        kind: "dispatch",
      });
    }
  }
  if (
    hasBoard &&
    !providedKinds.has("board_post") &&
    !providedKinds.has("board_task")
  ) {
    const posters = branchNodes.filter(
      (node) => node.postCount > 0 || (node.taskIds?.length || 0) > 0,
    );
    const sources = posters.length > 0 ? posters : branchNodes.slice(0, 1);
    if (sources.length === 0) {
      rawEdges.push({
        id: `board:${rootName}`,
        from: rootName,
        to: "board",
        kind: "board_post",
      });
    } else {
      for (const source of sources) {
        rawEdges.push({
          id: `board:${source.name}`,
          from: source.name,
          to: "board",
          kind: "board_post",
        });
      }
    }
  }
  if (!providedKinds.has("converge")) {
    rawEdges.push({
      id: "converge",
      from: hasBoard ? "board" : rootName,
      to: "converge",
      kind: "converge",
    });
  }
  if (!providedKinds.has("merge")) {
    for (const branch of branchNodes) {
      if (branch.mergedAt || branch.status === "merged") {
        rawEdges.push({
          id: `merge:${branch.name}`,
          from: branch.name,
          to: "converge",
          kind: "merge",
        });
      }
    }
  }

  const runningNames = new Set(
    nodes
      .filter((node) => node.isRunning || node.status === "running")
      .map((node) => node.name),
  );
  const seen = new Set<string>();
  const edges: RenderedEdge[] = [];

  for (const edge of rawEdges) {
    const key = edge.id || `${edge.kind}:${edge.from}->${edge.to}`;
    if (seen.has(key)) continue;
    seen.add(key);

    let start: GraphPoint | null = null;
    let end: GraphPoint | null = null;
    let vertical = false;

    if (edge.kind === "dispatch") {
      start = anchorRight(edge.from) || rootRight;
      end = anchorLeft(edge.to);
    } else if (edge.kind === "board_post" || edge.kind === "board_task") {
      if (!hasBoard) continue;
      start = anchorRight(edge.from) || rootRight;
      end = boardLeft;
    } else if (edge.kind === "converge") {
      start =
        anchorRight(edge.from) ||
        (hasBoard ? boardRight : rootRight);
      end = convergeLeft;
    } else if (edge.kind === "merge") {
      start = anchorRight(edge.from) || rootRight;
      end = convergeLeft;
    } else if (edge.kind === "plan_dep") {
      const fromBox = boxFor(edge.from);
      const toBox = boxFor(edge.to);
      if (fromBox && toBox) {
        start = {
          x: fromBox.x + fromBox.w / 2,
          y: fromBox.y + fromBox.h,
        };
        end = { x: toBox.x + toBox.w / 2, y: toBox.y };
        vertical = true;
      } else {
        start = anchorRight(edge.from) || rootRight;
        end = anchorLeft(edge.to);
      }
    } else {
      start = anchorRight(edge.from) || rootRight;
      end = anchorLeft(edge.to);
    }
    if (!start || !end) continue;
    const active =
      edge.active === true ||
      runningNames.has(edge.from) ||
      runningNames.has(edge.to) ||
      (edge.kind === "converge" &&
        (data.metrics?.runningCount || 0) > 0);
    edges.push({
      id: key,
      kind: edge.kind,
      d: bezierPath(start, end, vertical),
      active,
    });
  }

  return {
    rootNode,
    branchNodes,
    rootBox,
    branchBoxes,
    boardBox,
    convergeBox,
    canvasHeight,
    compact,
    hasBoard,
    edges,
  };
}


export function formatTickPct(timeMs: number, startMs: number, durationMs: number) {
  if (!Number.isFinite(timeMs) || !Number.isFinite(startMs)) return 0;
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 0;
  return Math.min(100, Math.max(0, ((timeMs - startMs) / durationMs) * 100));
}

export function timelineWindow(data: OrchestrationPayload) {
  const spans = data.timeline || [];
  const spanStarts = spans
    .map((span) => span.startMs)
    .filter((value) => Number.isFinite(value));
  const spanEnds = spans
    .map((span) => (Number.isFinite(span.endMs) ? span.endMs : span.startMs))
    .filter((value) => Number.isFinite(value));
  const minSpanStart = spanStarts.length ? Math.min(...spanStarts) : null;
  const maxSpanEnd = spanEnds.length ? Math.max(...spanEnds) : null;

  let startMs = data.timeWindow?.startMs;
  let endMs = data.timeWindow?.endMs;
  if (startMs === null || startMs === undefined || !Number.isFinite(startMs)) {
    startMs = minSpanStart;
  }
  if (endMs === null || endMs === undefined || !Number.isFinite(endMs)) {
    endMs = maxSpanEnd;
  }
  let durationMs = data.timeWindow?.durationMs;
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    durationMs =
      startMs !== null && endMs !== null
        ? Math.max(0, endMs - startMs)
        : 0;
  }
  if (durationMs <= 0) durationMs = 1;
  return {
    startMs: startMs ?? 0,
    durationMs,
  };
}

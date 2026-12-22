import { useMemo, useState } from "react";
import {
  Activity,
  Bot,
  Clock3,
  Coins,
  GitBranch,
  GitMerge,
  LoaderCircle,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  RefreshCw,
  Terminal,
  TriangleAlert,
} from "lucide-react";

import { useOrchestration } from "../hooks/use-orchestration";
import type { DashboardFilters } from "../lib/filters";
import {
  formatDuration,
  statusLabel,
  statusTone,
  truncateMiddle,
} from "../lib/format";
import {
  buildReplyThreads,
  buildTaskTree,
  computeSpanGeometry,
  formatCostUsd,
  formatTokens,
  groupOrchestrationRuns,
  isStragglerNode,
  orchestrationModeLabel,
  resolveRootTopic,
  type TaskTreeNode,
} from "../lib/orchestration";
import { cn } from "../lib/utils";
import type {
  BoardEntry,
  BoardEventTick,
  OrchestrationEdge,
  OrchestrationMode,
  OrchestrationNode,
  OrchestrationPayload,
  OrchestrationStage,
  OrchestrationStageKey,
  OrchestrationStageStatus,
  TimelineSpan,
  TopicSummary,
} from "../types";
import { Badge, EmptyState, IconButton, type BadgeTone } from "./ui/primitives";

const STAGE_ORDER: OrchestrationStageKey[] = [
  "dispatch",
  "execute",
  "board",
  "converge",
];

const STAGE_LABELS: Record<OrchestrationStageKey, string> = {
  dispatch: "派发 Dispatch",
  execute: "并行执行 Execute",
  board: "黑板/验证 Board",
  converge: "收口 Converge",
};

const BOARD_KIND_FILTERS = [
  { id: "all", label: "全部" },
  { id: "finding", label: "finding" },
  { id: "critique", label: "critique" },
  { id: "verify", label: "verify" },
  { id: "converge", label: "converge" },
] as const;

type BoardKindFilter = (typeof BOARD_KIND_FILTERS)[number]["id"];

const TASK_STATUS_TONE: Record<string, BadgeTone> = {
  open: "neutral",
  claimed: "amber",
  doing: "amber",
  proved: "green",
  done: "green",
  refuted: "red",
  failed: "red",
  split: "neutral",
};

function modeTone(mode: OrchestrationMode): BadgeTone {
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

function postKindTone(kind: string): BadgeTone {
  const value = String(kind || "").toLowerCase();
  if (value === "finding") return "green";
  if (value === "critique") return "amber";
  if (value === "verify") return "blue";
  if (value === "converge") return "green";
  return "neutral";
}

function resolveAuthorNode(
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

interface GraphPoint {
  x: number;
  y: number;
}

interface GraphBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface RenderedEdge {
  id: string;
  kind: OrchestrationEdge["kind"];
  d: string;
  active: boolean;
}

interface TopologyModel {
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
const ROOT_H = 96;
const BRANCH_X = 220;
const BRANCH_W = 410;
const BOARD_X = 665;
const BOARD_W = 160;
const BOARD_H = 112;
const CONVERGE_H = 112;
const NODE_H = 94;
const COMPACT_NODE_H = 78;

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

function bezierPath(start: GraphPoint, end: GraphPoint, vertical = false) {
  if (vertical) {
    const dy = Math.max(18, Math.abs(end.y - start.y) * 0.45);
    return `M ${start.x} ${start.y} C ${start.x} ${start.y + dy}, ${end.x} ${end.y - dy}, ${end.x} ${end.y}`;
  }
  const dx = Math.max(20, Math.abs(end.x - start.x) * 0.45);
  const direction = end.x >= start.x ? 1 : -1;
  return `M ${start.x} ${start.y} C ${start.x + dx * direction} ${start.y}, ${end.x - dx * direction} ${end.y}, ${end.x} ${end.y}`;
}

function buildTopology(data: OrchestrationPayload): TopologyModel {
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

function FlowNodeCard({
  node,
  box,
  selected,
  hovered,
  straggler,
  onSelect,
  onHover,
}: {
  node: OrchestrationNode;
  box: GraphBox;
  selected: boolean;
  hovered: boolean;
  straggler: boolean;
  onSelect: (name: string) => void;
  onHover: (name: string | null) => void;
}) {
  const usage = node.usage;
  const hasUsage = Boolean(
    usage && ((usage.totalTokens || 0) > 0 || (usage.costUsd || 0) > 0),
  );
  const durationMs =
    node.durationMs ||
    (node.runningElapsedSec !== null && node.runningElapsedSec !== undefined
      ? node.runningElapsedSec * 1000
      : 0);
  const merged = Boolean(node.mergedAt) || node.status === "merged";
  const title = [
    node.name,
    node.goal || node.task || node.summary || "",
  ]
    .filter(Boolean)
    .join("\n");

  return (
    <button
      type="button"
      className={cn(
        "flow-node",
        node.role === "root" && "is-root",
        selected && "is-selected",
        hovered && "is-hovered",
        straggler && "is-straggler",
        `tone-${statusTone(node.status)}`,
      )}
      style={{
        left: `${box.x / 10}%`,
        width: `${box.w / 10}%`,
        top: `${box.y}px`,
        height: `${box.h}px`,
      }}
      data-flow-node={node.name}
      data-node-role={node.role}
      data-straggler={straggler ? "true" : "false"}
      data-running={node.isRunning || node.status === "running" ? "true" : "false"}
      aria-pressed={selected}
      aria-label={`编排节点 ${node.name}`}
      title={title}
      onClick={() => onSelect(node.name)}
      onMouseEnter={() => onHover(node.name)}
      onMouseLeave={() => onHover(null)}
      onFocus={() => onHover(node.name)}
      onBlur={() => onHover(null)}
    >
      <span className="flow-node-row flow-node-head">
        <span className="flow-node-name font-mono">{node.name}</span>
        <span className="flow-node-agent">
          <Bot className="h-2.5 w-2.5" />
          {node.agent || "agent?"}
        </span>
      </span>
      <span className="flow-node-row flow-node-status">
        <span className="flow-node-status-main">
          {node.isRunning || node.status === "running" ? (
            <span className="running-pulse" />
          ) : (
            <span className={cn("flow-status-dot", `tone-${statusTone(node.status)}`)} />
          )}
          <Badge tone={statusTone(node.status)} mono>
            {statusLabel(node.status)}
          </Badge>
          {node.peerState ? (
            <span className="flow-node-peer font-mono">{node.peerState}</span>
          ) : null}
        </span>
        {straggler ? (
          <span className="flow-straggler-tag" data-straggler-tag>
            慢节点
          </span>
        ) : null}
      </span>
      <span className="flow-node-row flow-node-timing font-mono tabular">
        <Clock3 className="h-2.5 w-2.5" />
        <span>{formatDuration(durationMs / 1000)}</span>
        <span className="flow-node-divider">·</span>
        <span>{node.turns} 轮</span>
        {node.quotaFallbackCount > 0 ? (
          <span className="flow-node-fallback">↓{node.quotaFallbackCount}</span>
        ) : null}
      </span>
      <span className="flow-node-row flow-node-foot">
        {hasUsage && usage ? (
          <span className="flow-node-usage font-mono tabular">
            <Coins className="h-2.5 w-2.5" />
            {formatTokens(usage.totalTokens)} · {formatCostUsd(usage.costUsd)}
          </span>
        ) : null}
        {merged ? (
          <span className="flow-node-tag is-merged">
            <GitMerge className="h-2.5 w-2.5" />
            merged
          </span>
        ) : node.worktreeBranch ? (
          <span
            className="flow-node-tag is-worktree font-mono"
            title={node.worktreeBranch}
          >
            <GitBranch className="h-2.5 w-2.5" />
            {truncateMiddle(node.worktreeBranch, 16)}
          </span>
        ) : null}
        {!hasUsage && !merged && !node.worktreeBranch ? (
          <span className="flow-node-usage is-muted font-mono tabular">
            {node.postCount > 0 ? `${node.postCount} posts` : "—"}
          </span>
        ) : null}
      </span>
    </button>
  );
}

function TaskTreeRows({
  nodes,
  expandedTasks,
  onToggleTask,
  resolveOwner,
  onSelect,
  activeTopic,
}: {
  nodes: TaskTreeNode[];
  expandedTasks: Set<number>;
  onToggleTask: (id: number) => void;
  resolveOwner: (owner: string | null | undefined) => string | null;
  onSelect: (name: string) => void;
  activeTopic: string | null;
}) {
  return (
    <>
      {nodes.map((treeNode) => {
        const task = treeNode.task;
        const expanded = expandedTasks.has(task.id);
        const ownerTarget = resolveOwner(task.owner);
        const active = Boolean(
          activeTopic &&
            (task.owner === activeTopic || ownerTarget === activeTopic),
        );
        return (
          <div key={task.id} className="flow-task-branch">
            <div
              className={cn("flow-task-row", active && "is-active")}
              style={{ paddingLeft: `${8 + Math.min(treeNode.depth, 2) * 16}px` }}
              data-flow-task={task.id}
              data-task-depth={Math.min(treeNode.depth, 2)}
            >
              <div className="flow-task-main">
                <span className="flow-task-id font-mono tabular">
                  T#{task.id}
                </span>
                <Badge tone={TASK_STATUS_TONE[task.status] || "neutral"} mono>
                  {task.status}
                </Badge>
                <span className="flow-task-title">{task.title}</span>
                {task.owner ? (
                  ownerTarget ? (
                    <button
                      type="button"
                      className="flow-task-owner is-link font-mono"
                      data-flow-task-owner={task.owner}
                      onClick={() => onSelect(ownerTarget)}
                      title={`定位 ${ownerTarget}`}
                    >
                      @{task.owner}
                    </button>
                  ) : (
                    <span className="flow-task-owner font-mono">
                      @{task.owner}
                    </span>
                  )
                ) : null}
                {task.verifyCmd ? (
                  <span
                    className="flow-verify-cmd font-mono"
                    data-flow-verify-cmd={task.verifyCmd}
                    title={
                      task.verifyCwd
                        ? `${task.verifyCmd}\n${task.verifyCwd}`
                        : task.verifyCmd
                    }
                  >
                    <Terminal className="h-2.5 w-2.5" />
                    {task.verifyCmd}
                  </span>
                ) : null}
                {task.result ? (
                  <button
                    type="button"
                    className="flow-task-toggle"
                    aria-expanded={expanded}
                    onClick={() => onToggleTask(task.id)}
                    data-flow-task-toggle={task.id}
                  >
                    {expanded ? "收起结果" : "展开结果"}
                  </button>
                ) : null}
              </div>
              {task.result && expanded ? (
                <pre className="flow-task-result" data-flow-task-result={task.id}>
                  {task.result}
                </pre>
              ) : null}
            </div>
            {treeNode.children.length > 0 ? (
              <TaskTreeRows
                nodes={treeNode.children}
                expandedTasks={expandedTasks}
                onToggleTask={onToggleTask}
                resolveOwner={resolveOwner}
                onSelect={onSelect}
                activeTopic={activeTopic}
              />
            ) : null}
          </div>
        );
      })}
    </>
  );
}

function BoardPostCard({
  entry,
  depth,
  expanded,
  active,
  authorTarget,
  onToggle,
  onSelectAuthor,
}: {
  entry: BoardEntry;
  depth: number;
  expanded: boolean;
  active: boolean;
  authorTarget: string | null;
  onToggle: () => void;
  onSelectAuthor: (name: string) => void;
}) {
  return (
    <article
      className={cn(
        "flow-post",
        active && "is-active",
        depth > 0 && "is-reply",
      )}
      style={{ marginLeft: `${Math.min(depth, 3) * 16}px` }}
      data-flow-post={entry.seq}
      data-post-depth={Math.min(depth, 3)}
    >
      <header className="flow-post-head">
        <span className="flow-post-seq font-mono tabular">#{entry.seq}</span>
        {authorTarget ? (
          <button
            type="button"
            className="flow-post-author is-link"
            data-flow-author={entry.from}
            onClick={(event) => {
              event.stopPropagation();
              onSelectAuthor(authorTarget);
            }}
            title={`定位分支 ${authorTarget}`}
          >
            {entry.from}
          </button>
        ) : (
          <span className="flow-post-author" data-flow-author={entry.from}>
            {entry.from}
          </span>
        )}
        <Badge tone={postKindTone(entry.kind)} mono>
          {entry.kind || "note"}
        </Badge>
        {entry.replyTo ? (
          <span className="flow-post-ref font-mono">re:#{entry.replyTo}</span>
        ) : null}
        {entry.taskId ? (
          <span className="flow-post-ref font-mono">T#{entry.taskId}</span>
        ) : null}
        {entry.time ? (
          <span className="flow-post-time font-mono tabular">{entry.time}</span>
        ) : null}
      </header>
      <button
        type="button"
        className={cn(
          "flow-post-text",
          !expanded && "is-collapsed",
        )}
        aria-expanded={expanded}
        onClick={onToggle}
        data-flow-post-toggle={entry.seq}
        title={expanded ? "收起正文" : "展开完整正文"}
      >
        {entry.text || "（空消息）"}
      </button>
    </article>
  );
}

function formatTickPct(timeMs: number, startMs: number, durationMs: number) {
  if (!Number.isFinite(timeMs) || !Number.isFinite(startMs)) return 0;
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 0;
  return Math.min(100, Math.max(0, ((timeMs - startMs) / durationMs) * 100));
}

function timelineWindow(data: OrchestrationPayload) {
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

function StageStepper({ stages }: { stages: OrchestrationStage[] }) {
  const byKey = new Map(stages.map((stage) => [stage.key, stage]));
  return (
    <ol className="flow-stages" aria-label="编排阶段">
      {STAGE_ORDER.map((key, index) => {
        const stage = byKey.get(key);
        const status: OrchestrationStageStatus = stage?.status || "idle";
        return (
          <li
            key={key}
            className={cn("flow-stage", `is-${status}`)}
            data-flow-stage={key}
            data-status={status}
            title={stage?.label || STAGE_LABELS[key]}
          >
            <span className="flow-stage-index font-mono tabular">
              {index + 1}
            </span>
            <span className="flow-stage-copy">
              <span className="flow-stage-label">
                {STAGE_LABELS[key]}
              </span>
              <span className="flow-stage-detail">
                {stage?.detail || "—"}
              </span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

export interface FlowViewProps {
  topics: TopicSummary[];
  filters: DashboardFilters;
  selectedTopic: string | null;
  overviewGeneratedAt?: string | null;
  onSelect: (name: string) => void;
}

export function FlowView({
  topics,
  filters,
  selectedTopic,
  overviewGeneratedAt,
  onSelect,
}: FlowViewProps) {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [onlyMulti, setOnlyMulti] = useState(true);
  const [hoveredTopic, setHoveredTopic] = useState<string | null>(null);
  const [boardKindFilter, setBoardKindFilter] =
    useState<BoardKindFilter>("all");
  const [expandedPosts, setExpandedPosts] = useState<Set<number>>(
    () => new Set(),
  );
  const [expandedTasks, setExpandedTasks] = useState<Set<number>>(
    () => new Set(),
  );

  const allRuns = useMemo(
    () => groupOrchestrationRuns(topics, filters, false),
    [topics, filters],
  );
  const multiRuns = useMemo(
    () => allRuns.filter((run) => run.isMulti),
    [allRuns],
  );
  const selectedRoot = useMemo(
    () => resolveRootTopic(topics, selectedTopic),
    [topics, selectedTopic],
  );
  const baseRuns = onlyMulti ? multiRuns : allRuns;
  const activeRoot =
    selectedRoot || baseRuns[0]?.rootName || allRuns[0]?.rootName || null;
  const visibleRuns = onlyMulti
    ? allRuns.filter(
        (run) => run.isMulti || run.rootName === activeRoot,
      )
    : allRuns;

  const { data, loading, error, reload } = useOrchestration(
    activeRoot,
    overviewGeneratedAt,
  );
  const displayData = useMemo(() => {
    if (!data || !activeRoot) return null;
    if (
      data.rootTopic !== activeRoot &&
      data.requestedTopic !== activeRoot
    ) {
      return null;
    }
    return data;
  }, [activeRoot, data]);

  const topology = useMemo(
    () => (displayData ? buildTopology(displayData) : null),
    [displayData],
  );
  const taskTree = useMemo(
    () => buildTaskTree(displayData?.board?.tasks || []),
    [displayData],
  );
  const filteredPosts = useMemo(() => {
    const posts = displayData?.board?.posts || [];
    if (boardKindFilter === "all") return posts;
    return posts.filter(
      (post) =>
        String(post.kind || "").toLowerCase() === boardKindFilter,
    );
  }, [boardKindFilter, displayData]);
  const threads = useMemo(
    () => buildReplyThreads(filteredPosts),
    [filteredPosts],
  );

  const highlightTopic = hoveredTopic || selectedTopic;
  const windowInfo = useMemo(
    () => (displayData ? timelineWindow(displayData) : null),
    [displayData],
  );

  const boardHasContent = Boolean(
    displayData &&
      ((displayData.board?.posts?.length || 0) > 0 ||
        (displayData.board?.tasks?.length || 0) > 0),
  );
  const rootNode =
    displayData?.nodes?.find((node) => node.role === "root") ||
    displayData?.nodes?.find(
      (node) => node.name === displayData.rootTopic,
    ) ||
    displayData?.nodes?.[0] ||
    null;

  function togglePost(seq: number) {
    setExpandedPosts((current) => {
      const next = new Set(current);
      if (next.has(seq)) next.delete(seq);
      else next.add(seq);
      return next;
    });
  }

  function toggleTask(id: number) {
    setExpandedTasks((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function handleSpanSelect(span: TimelineSpan) {
    if (displayData?.nodes.some((node) => node.name === span.topic)) {
      onSelect(span.topic);
      return;
    }
    if (topics.some((topic) => topic.name === span.topic)) {
      onSelect(span.topic);
    }
  }

  const lanes = useMemo(() => {
    if (!displayData) return [];
    const nodes = displayData.nodes || [];
    const spans = displayData.timeline || [];
    const nodeNames = new Set(nodes.map((node) => node.name));
    const laneList: Array<{
      name: string;
      node: OrchestrationNode | null;
      spans: TimelineSpan[];
    }> = nodes.map((node) => ({
      name: node.name,
      node,
      spans: spans.filter((span) => span.topic === node.name),
    }));
    const extraNames = [
      ...new Set(
        spans
          .map((span) => span.topic)
          .filter((topic) => topic && !nodeNames.has(topic)),
      ),
    ];
    for (const name of extraNames) {
      laneList.push({
        name,
        node: null,
        spans: spans.filter((span) => span.topic === name),
      });
    }
    return laneList;
  }, [displayData]);

  const resolveAuthor = (author: string | null | undefined, preferredTopic?: string | null) =>
    resolveAuthorNode(author, displayData?.nodes || [], preferredTopic);

  const boardTickPct = (tick: BoardEventTick) =>
    windowInfo
      ? formatTickPct(tick.timeMs, windowInfo.startMs, windowInfo.durationMs)
      : 0;

  return (
    <div
      className={cn(
        "flow-view",
        sidebarCollapsed && "is-sidebar-collapsed",
      )}
      data-peer-board
      data-flow-view
    >
      <aside
        className={cn(
          "flow-sidebar",
          sidebarCollapsed && "is-collapsed",
        )}
        aria-label="编排 Run 列表"
      >
        {sidebarCollapsed ? (
          <div className="flow-sidebar-rail">
            <IconButton
              label="展开 Run 列表"
              size="xs"
              variant="ghost"
              data-flow-action="expand-sidebar"
              onClick={() => setSidebarCollapsed(false)}
            >
              <PanelLeftOpen className="h-3.5 w-3.5" />
            </IconButton>
          </div>
        ) : (
          <>
            <header className="flow-sidebar-head">
              <div className="flow-sidebar-title">
                <span className="flow-sidebar-kicker">ORCHESTRATION</span>
                <span className="flow-sidebar-heading">
                  Runs
                  <span className="flow-sidebar-count font-mono tabular">
                    {visibleRuns.length}
                  </span>
                </span>
              </div>
              <IconButton
                label="折叠 Run 列表"
                size="xs"
                variant="ghost"
                data-flow-action="collapse-sidebar"
                onClick={() => setSidebarCollapsed(true)}
              >
                <PanelLeftClose className="h-3.5 w-3.5" />
              </IconButton>
            </header>
            <div
              className="flow-run-filter segmented-control"
              role="group"
              aria-label="Run 筛选"
            >
              <button
                type="button"
                className={cn(
                  "segmented-item",
                  onlyMulti && "is-active",
                )}
                aria-pressed={onlyMulti}
                data-flow-run-filter="multi"
                onClick={() => setOnlyMulti(true)}
              >
                仅多路
              </button>
              <button
                type="button"
                className={cn(
                  "segmented-item",
                  !onlyMulti && "is-active",
                )}
                aria-pressed={!onlyMulti}
                data-flow-run-filter="all"
                onClick={() => setOnlyMulti(false)}
              >
                全部
              </button>
            </div>
            <div className="flow-run-list scroll-stable">
              {visibleRuns.length === 0 ? (
                <div className="flow-sidebar-empty">
                  没有匹配的编排 Run，切换到「全部」查看。
                </div>
              ) : (
                visibleRuns.map((run) => {
                  const active = run.rootName === activeRoot;
                  const progress =
                    run.tasksTotal > 0
                      ? Math.round((run.tasksDone / run.tasksTotal) * 100)
                      : 0;
                  return (
                    <button
                      key={run.rootName}
                      type="button"
                      className={cn(
                        "flow-run-item",
                        active && "is-active",
                        run.active && "is-active-run",
                      )}
                      data-flow-run={run.rootName}
                      aria-pressed={active}
                      aria-label={`查看编排 Run ${run.rootName}`}
                      onClick={() => onSelect(run.rootName)}
                    >
                      <span className="flow-run-head">
                        <span
                          className={cn(
                            "flow-status-dot",
                            `tone-${statusTone(run.status)}`,
                          )}
                        />
                        <span className="flow-run-name font-mono">
                          {run.rootName}
                        </span>
                        <Badge tone={modeTone(run.mode)} mono>
                          {orchestrationModeLabel(run.mode)}
                        </Badge>
                      </span>
                      <span className="flow-run-meta font-mono tabular">
                        <span>{run.nodeCount} 节点</span>
                        {run.tasksTotal > 0 ? (
                          <span>
                            任务 {run.tasksDone}/{run.tasksTotal}
                          </span>
                        ) : null}
                        {run.tokens > 0 || run.costUsd > 0 ? (
                          <span>
                            {formatTokens(run.tokens)} ·{" "}
                            {formatCostUsd(run.costUsd)}
                          </span>
                        ) : null}
                      </span>
                      {run.tasksTotal > 0 ? (
                        <span className="flow-run-progress">
                          <span
                            className="flow-run-progress-bar"
                            style={{ width: `${progress}%` }}
                          />
                        </span>
                      ) : null}
                    </button>
                  );
                })
              )}
            </div>
          </>
        )}
      </aside>

      <main className="flow-main scroll-stable" data-flow-main>
        {!activeRoot ? (
          <div className="flow-empty-wrap">
            <EmptyState
              title="暂无编排 Run"
              description="选择话题或在看板中打开带分支 / 黑板的话题。"
            />
          </div>
        ) : !displayData ? (
          error ? (
            <div className="flow-error-panel" role="alert">
              <TriangleAlert className="h-4 w-4" />
              <span>{error}</span>
              <button
                type="button"
                className="flow-retry-button"
                data-flow-action="retry"
                onClick={reload}
              >
                重试
              </button>
            </div>
          ) : (
            <div className="flow-loading-panel" data-flow-loading>
              <LoaderCircle className="h-4 w-4 animate-spin" />
              正在加载编排拓扑…
            </div>
          )
        ) : (
          <>
            {error ? (
              <div className="flow-inline-error" role="alert">
                <TriangleAlert className="h-3.5 w-3.5" />
                <span>刷新失败：{error}</span>
                <button
                  type="button"
                  className="flow-retry-button"
                  onClick={reload}
                >
                  重试
                </button>
              </div>
            ) : null}

            <section
              className="flow-summary"
              aria-label="编排摘要"
              data-flow-summary
            >
              <div className="flow-summary-head">
                <div className="flow-summary-title-group">
                  <Badge
                    tone={modeTone(displayData.mode)}
                    mono
                    title={`mode: ${displayData.mode}`}
                  >
                    {orchestrationModeLabel(displayData.mode)}
                  </Badge>
                  <h2
                    className="flow-summary-title font-mono"
                    title={displayData.rootTopic}
                  >
                    {displayData.rootTopic}
                  </h2>
                  {rootNode ? (
                    <Badge tone={statusTone(rootNode.status)} mono>
                      {statusLabel(rootNode.status)}
                    </Badge>
                  ) : null}
                  {displayData.metrics.converged ? (
                    <Badge tone="green" mono>
                      已收敛
                    </Badge>
                  ) : null}
                </div>
                <div className="flow-summary-actions">
                  {loading ? (
                    <span className="flow-refreshing font-mono">
                      刷新中…
                    </span>
                  ) : null}
                  <IconButton
                    label="刷新编排"
                    size="xs"
                    variant="ghost"
                    data-flow-action="refresh"
                    onClick={reload}
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                  </IconButton>
                </div>
              </div>

              {displayData.goal || displayData.summaryText ? (
                <p
                  className="flow-summary-goal"
                  title={displayData.goal || displayData.summaryText || ""}
                >
                  {displayData.goal || displayData.summaryText}
                </p>
              ) : null}

              <div className="flow-metrics" data-flow-metrics>
                <span className="flow-metric" data-flow-metric="nodes">
                  <GitBranch className="h-3 w-3" />
                  <strong className="font-mono tabular">
                    {displayData.metrics.nodeCount}
                  </strong>
                  节点 ·{" "}
                  <span className="font-mono tabular">
                    {displayData.metrics.branchCount}
                  </span>{" "}
                  分支
                </span>
                <span className="flow-metric" data-flow-metric="concurrency">
                  <Activity className="h-3 w-3" />
                  峰值并发{" "}
                  <strong className="font-mono tabular">
                    {displayData.metrics.peakConcurrency}
                  </strong>
                </span>
                <span className="flow-metric" data-flow-metric="duration">
                  <Clock3 className="h-3 w-3" />
                  总耗时{" "}
                  <strong className="font-mono tabular">
                    {formatDuration(
                      (displayData.metrics.wallDurationMs ||
                        displayData.timeWindow?.durationMs ||
                        0) / 1000,
                    )}
                  </strong>
                </span>
                <span className="flow-metric" data-flow-metric="merged">
                  <GitMerge className="h-3 w-3" />
                  合入{" "}
                  <strong className="font-mono tabular">
                    {displayData.metrics.mergedCount}
                  </strong>
                </span>
                <span className="flow-metric" data-flow-metric="board">
                  <MessageSquare className="h-3 w-3" />
                  黑板{" "}
                  <span className="font-mono tabular">
                    {displayData.metrics.postsCount}
                  </span>{" "}
                  贴 · 任务{" "}
                  <span className="font-mono tabular">
                    {displayData.metrics.tasksDone}/
                    {displayData.metrics.tasksTotal}
                  </span>
                </span>
                {displayData.metrics.usage ? (
                  <span className="flow-metric" data-flow-metric="usage">
                    <Coins className="h-3 w-3" />
                    <strong className="font-mono tabular">
                      {formatTokens(displayData.metrics.usage.totalTokens)}
                    </strong>{" "}
                    ·{" "}
                    <span className="font-mono tabular">
                      {formatCostUsd(displayData.metrics.usage.costUsd)}
                    </span>
                  </span>
                ) : null}
                {displayData.metrics.runningCount > 0 ? (
                  <span
                    className="flow-metric is-running"
                    data-flow-metric="running"
                  >
                    <Play className="h-3 w-3" />
                    运行中{" "}
                    <span className="font-mono tabular">
                      {displayData.metrics.runningCount}
                    </span>
                  </span>
                ) : null}
                {displayData.metrics.failedCount > 0 ? (
                  <span
                    className="flow-metric is-danger"
                    data-flow-metric="failed"
                  >
                    <TriangleAlert className="h-3 w-3" />
                    失败{" "}
                    <span className="font-mono tabular">
                      {displayData.metrics.failedCount}
                    </span>
                  </span>
                ) : null}
              </div>

              <StageStepper stages={displayData.stages || []} />
            </section>

            {topology ? (
              <section
                className="flow-section flow-topology-section"
                aria-label="编排拓扑"
                data-flow-topology
              >
                <header className="flow-section-head">
                  <div>
                    <h3>编排拓扑</h3>
                    <span>
                      Root → Dispatch → Board → Converge
                    </span>
                  </div>
                  <span className="flow-section-meta font-mono tabular">
                    {displayData.nodes.length} nodes ·{" "}
                    {topology.edges.length} edges
                  </span>
                </header>
                {displayData.nodes.length === 0 ? (
                  <EmptyState
                    title="暂无节点"
                    description="编排接口未返回节点信息。"
                  />
                ) : (
                  <div className="flow-graph-scroll scroll-stable">
                    <div
                      className="flow-graph-canvas"
                      style={{
                        height: `${topology.canvasHeight}px`,
                      }}
                      data-flow-graph
                      data-graph-compact={topology.compact ? "true" : "false"}
                    >
                      <div
                        className="flow-graph-band is-root"
                        style={{
                          left: `${topology.rootBox.x / 10}%`,
                          width: `${topology.rootBox.w / 10}%`,
                        }}
                      />
                      <div
                        className="flow-graph-band is-branch"
                        style={{
                          left:
                            topology.branchNodes.length > 0
                              ? `${BRANCH_X / 10}%`
                              : "0%",
                          width:
                            topology.branchNodes.length > 0
                              ? `${BRANCH_W / 10}%`
                              : "0%",
                        }}
                      />
                      {topology.hasBoard ? (
                        <div
                          className="flow-graph-band is-board"
                          style={{
                            left: `${BOARD_X / 10}%`,
                            width: `${BOARD_W / 10}%`,
                          }}
                        />
                      ) : null}
                      <div
                        className="flow-graph-band is-converge"
                        style={{
                          left: `${topology.convergeBox.x / 10}%`,
                          width: `${topology.convergeBox.w / 10}%`,
                        }}
                      />

                      <svg
                        className="flow-graph-edges"
                        viewBox={`0 0 1000 ${topology.canvasHeight}`}
                        preserveAspectRatio="none"
                        aria-hidden="true"
                      >
                        {topology.edges.map((edge) => (
                          <path
                            key={edge.id}
                            d={edge.d}
                            className={cn(
                              "flow-edge",
                              `kind-${edge.kind}`,
                              edge.active && "is-active",
                            )}
                            data-flow-edge={edge.id}
                            data-edge-kind={edge.kind}
                            vectorEffect="non-scaling-stroke"
                          />
                        ))}
                      </svg>

                      {topology.rootNode ? (
                        <FlowNodeCard
                          node={topology.rootNode}
                          box={topology.rootBox}
                          selected={selectedTopic === topology.rootNode.name}
                          hovered={hoveredTopic === topology.rootNode.name}
                          straggler={false}
                          onSelect={onSelect}
                          onHover={setHoveredTopic}
                        />
                      ) : null}

                      {topology.branchNodes.map((node) => {
                        const box = topology.branchBoxes.get(node.name);
                        if (!box) return null;
                        const straggler = isStragglerNode(
                          node,
                          displayData.metrics.medianBranchDurationMs,
                        );
                        return (
                          <FlowNodeCard
                            key={node.name}
                            node={node}
                            box={box}
                            selected={selectedTopic === node.name}
                            hovered={hoveredTopic === node.name}
                            straggler={straggler}
                            onSelect={onSelect}
                            onHover={setHoveredTopic}
                          />
                        );
                      })}

                      {topology.hasBoard && topology.boardBox ? (
                        <button
                          type="button"
                          className="flow-special-card is-board"
                          style={{
                            left: `${topology.boardBox.x / 10}%`,
                            width: `${topology.boardBox.w / 10}%`,
                            top: `${topology.boardBox.y}px`,
                            height: `${topology.boardBox.h}px`,
                          }}
                          data-flow-special="board"
                          aria-label="共享黑板 board.db"
                          onClick={() => {
                            const section =
                              typeof document !== "undefined"
                                ? document.getElementById(
                                    "flow-board-section",
                                  )
                                : null;
                            section?.scrollIntoView?.({
                              behavior: "smooth",
                              block: "start",
                            });
                          }}
                        >
                          <span className="flow-special-kicker">
                            共享黑板 board.db
                          </span>
                          <strong className="flow-special-value font-mono tabular">
                            {displayData.metrics.postsCount} posts
                          </strong>
                          <span className="flow-special-sub font-mono tabular">
                            tasks {displayData.metrics.tasksDone}/
                            {displayData.metrics.tasksTotal}
                          </span>
                          <span className="flow-special-foot">
                            {displayData.board.source} ·{" "}
                            {displayData.metrics.converged
                              ? "已收敛"
                              : "进行中"}
                          </span>
                        </button>
                      ) : null}

                      <div
                        className="flow-special-card is-converge"
                        style={{
                          left: `${topology.convergeBox.x / 10}%`,
                          width: `${topology.convergeBox.w / 10}%`,
                          top: `${topology.convergeBox.y}px`,
                          height: `${topology.convergeBox.h}px`,
                        }}
                        data-flow-special="converge"
                      >
                        <span className="flow-special-kicker">
                          收口 Convergence
                        </span>
                        <strong className="flow-special-value font-mono tabular">
                          {displayData.metrics.mergedCount} merged
                        </strong>
                        <span className="flow-special-sub font-mono tabular">
                          {displayData.metrics.nodeCount} nodes
                        </span>
                        <span className="flow-special-foot">
                          {displayData.metrics.converged
                            ? "已收敛"
                            : displayData.metrics.runningCount > 0
                              ? "运行中"
                              : "待收口"}
                        </span>
                      </div>
                    </div>
                  </div>
                )}
              </section>
            ) : null}

            {windowInfo ? (
              <section
                className="flow-section flow-timeline-section"
                aria-label="同步并发泳道"
                data-flow-timeline
              >
                <header className="flow-section-head">
                  <div>
                    <h3>同步并发泳道</h3>
                    <span>
                      0s →{" "}
                      {formatDuration(windowInfo.durationMs / 1000)}
                    </span>
                  </div>
                  <span className="flow-section-meta font-mono tabular">
                    {displayData.timeline.length} spans · {lanes.length}{" "}
                    lanes
                  </span>
                </header>

                <div className="flow-timeline">
                  <div className="flow-timeline-ruler" data-flow-ruler>
                    <div className="flow-ruler-label" />
                    <div className="flow-ruler-track">
                      {[0, 0.25, 0.5, 0.75, 1].map((ratio, index) => (
                        <span
                          key={ratio}
                          className={cn(
                            "flow-ruler-tick",
                            index === 4 && "is-last",
                          )}
                          style={{ left: `${ratio * 100}%` }}
                        >
                          <span className="font-mono tabular">
                            {formatDuration(
                              (windowInfo.durationMs / 1000) * ratio,
                            )}
                          </span>
                        </span>
                      ))}
                      <div
                        className="flow-board-ticks"
                        aria-label="黑板事件刻度"
                      >
                        {(displayData.boardTicks || []).map((tick) => (
                          <button
                            key={`${tick.seq}-${tick.timeMs}`}
                            type="button"
                            className={cn(
                              "flow-board-tick",
                              `kind-${String(tick.kind || "").toLowerCase()}`,
                            )}
                            style={{
                              left: `${boardTickPct(tick)}%`,
                            }}
                            data-flow-tick={tick.seq}
                            data-tick-kind={tick.kind}
                            title={`#${tick.seq} ${tick.author} · ${tick.kind}\n${tick.preview}`}
                            aria-label={`黑板事件 #${tick.seq} ${tick.author} ${tick.kind}: ${tick.preview}`}
                          />
                        ))}
                      </div>
                    </div>
                  </div>

                  <div className="flow-lanes">
                    {lanes.length === 0 ? (
                      <div className="flow-empty-note">
                        该 Run 暂无轮次时间轴数据
                      </div>
                    ) : (
                      lanes.map((lane) => {
                        const node = lane.node;
                        const straggler = Boolean(
                          node &&
                            node.role === "branch" &&
                            isStragglerNode(
                              node,
                              displayData.metrics
                                .medianBranchDurationMs,
                            ),
                        );
                        const laneSelected = selectedTopic === lane.name;
                        const laneHovered = hoveredTopic === lane.name;
                        const laneDurationMs = node
                          ? node.durationMs ||
                            (node.runningElapsedSec || 0) * 1000
                          : lane.spans.reduce(
                              (max, span) =>
                                Math.max(max, span.durationMs || 0),
                              0,
                            );
                        return (
                          <div
                            key={lane.name}
                            className={cn(
                              "flow-lane",
                              laneSelected && "is-selected",
                              laneHovered && "is-hovered",
                              straggler && "is-straggler",
                            )}
                            data-flow-lane={lane.name}
                            data-lane-straggler={
                              straggler ? "true" : "false"
                            }
                            onMouseEnter={() => setHoveredTopic(lane.name)}
                            onMouseLeave={() => setHoveredTopic(null)}
                          >
                            <button
                              type="button"
                              className="flow-lane-label"
                              data-flow-lane-label={lane.name}
                              aria-label={`选择泳道 ${lane.name}`}
                              title={lane.name}
                              onClick={() => onSelect(lane.name)}
                            >
                              <span
                                className={cn(
                                  "flow-status-dot",
                                  `tone-${statusTone(
                                    node?.status || "idle",
                                  )}`,
                                )}
                              />
                              <span className="flow-lane-name font-mono">
                                {lane.name}
                              </span>
                              <span className="flow-lane-agent">
                                {node?.agent || "—"}
                              </span>
                              {straggler ? (
                                <span className="flow-straggler-tag">
                                  慢节点
                                </span>
                              ) : null}
                            </button>
                            <div className="flow-lane-track">
                              {lane.spans.map((span) => {
                                const geometry = computeSpanGeometry(
                                  span,
                                  windowInfo.startMs,
                                  windowInfo.durationMs,
                                );
                                const spanTitle = [
                                  span.label || span.topic,
                                  span.round > 0
                                    ? `round ${span.round}`
                                    : null,
                                  formatDuration(span.durationMs / 1000),
                                  formatTokens(span.tokens),
                                  formatCostUsd(span.costUsd),
                                  span.estimated ? "estimated" : null,
                                ]
                                  .filter(Boolean)
                                  .join(" · ");
                                return (
                                  <button
                                    key={span.id}
                                    type="button"
                                    className={cn(
                                      "flow-span",
                                      `is-${span.status}`,
                                      span.estimated && "is-estimated",
                                    )}
                                    style={{
                                      left: `${geometry.leftPct}%`,
                                      width: `${geometry.widthPct}%`,
                                    }}
                                    data-flow-span={span.id}
                                    data-span-status={span.status}
                                    data-span-topic={span.topic}
                                    title={spanTitle}
                                    aria-label={`轮次 ${span.label || span.topic} ${
                                      span.round > 0
                                        ? `round ${span.round}`
                                        : ""
                                    }`.trim()}
                                    onMouseEnter={() =>
                                      setHoveredTopic(span.topic)
                                    }
                                    onMouseLeave={() =>
                                      setHoveredTopic(null)
                                    }
                                    onClick={() => handleSpanSelect(span)}
                                  >
                                    <span className="flow-span-fill" />
                                    {span.status === "running" ? (
                                      <span className="flow-span-pulse" />
                                    ) : null}
                                    {geometry.widthPct >= 8 &&
                                    span.round > 0 ? (
                                      <span className="flow-span-label font-mono">
                                        {span.estimated ? "~" : ""}R
                                        {span.round}
                                      </span>
                                    ) : null}
                                  </button>
                                );
                              })}
                              {straggler && laneDurationMs > 0 ? (
                                <span
                                  className="flow-lane-tail font-mono tabular"
                                  data-flow-lane-tail={lane.name}
                                >
                                  {formatDuration(
                                    laneDurationMs / 1000,
                                  )}
                                </span>
                              ) : null}
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              </section>
            ) : null}

            {boardHasContent ? (
              <section
                id="flow-board-section"
                className="flow-section flow-board-section"
                aria-label="黑板协作"
                data-flow-board
              >
                <header className="flow-section-head">
                  <div>
                    <h3>黑板协作</h3>
                    <span>
                      board.db · {displayData.board.source} · head #
                      {displayData.board.head}
                    </span>
                  </div>
                  <span className="flow-section-meta font-mono tabular">
                    {displayData.board.posts.length} posts ·{" "}
                    {displayData.board.tasks.length} tasks
                  </span>
                </header>
                <div className="flow-board-grid">
                  {displayData.board.tasks.length > 0 ? (
                    <div className="flow-board-panel" data-flow-tasks>
                      <div className="flow-board-panel-head">
                        <h4>任务池 DAG</h4>
                        <span className="font-mono text-[10px] tabular text-[var(--subtle-foreground)]">
                          {displayData.metrics.tasksDone}/
                          {displayData.metrics.tasksTotal} done
                        </span>
                      </div>
                      <div className="flow-task-tree">
                        <TaskTreeRows
                          nodes={taskTree}
                          expandedTasks={expandedTasks}
                          onToggleTask={toggleTask}
                          resolveOwner={(owner) => resolveAuthor(owner)}
                          onSelect={onSelect}
                          activeTopic={highlightTopic}
                        />
                      </div>
                    </div>
                  ) : null}

                  {displayData.board.posts.length > 0 ? (
                    <div className="flow-board-panel" data-flow-posts>
                      <div className="flow-board-panel-head">
                        <h4>黑板消息线索</h4>
                        <div
                          className="flow-kind-filters"
                          role="group"
                          aria-label="黑板消息筛选"
                        >
                          {BOARD_KIND_FILTERS.map((item) => (
                            <button
                              key={item.id}
                              type="button"
                              className={cn(
                                "flow-kind-filter",
                                boardKindFilter === item.id && "is-active",
                              )}
                              aria-pressed={boardKindFilter === item.id}
                              data-flow-kind-filter={item.id}
                              onClick={() => setBoardKindFilter(item.id)}
                            >
                              {item.label}
                            </button>
                          ))}
                        </div>
                      </div>
                      {threads.length > 0 ? (
                        <div className="flow-thread-list">
                          {threads.map((thread) => (
                            <div
                              key={thread.root.seq}
                              className="flow-thread"
                              data-flow-thread={thread.root.seq}
                            >
                              <BoardPostCard
                                entry={thread.root}
                                depth={0}
                                expanded={expandedPosts.has(
                                  thread.root.seq,
                                )}
                                active={Boolean(
                                  highlightTopic &&
                                    resolveAuthor(
                                      thread.root.from,
                                      thread.root.topic,
                                    ) === highlightTopic,
                                )}
                                authorTarget={resolveAuthor(
                                  thread.root.from,
                                  thread.root.topic,
                                )}
                                onToggle={() =>
                                  togglePost(thread.root.seq)
                                }
                                onSelectAuthor={onSelect}
                              />
                              {thread.replies.map((reply) => (
                                <BoardPostCard
                                  key={reply.entry.seq}
                                  entry={reply.entry}
                                  depth={reply.depth}
                                  expanded={expandedPosts.has(
                                    reply.entry.seq,
                                  )}
                                  active={Boolean(
                                    highlightTopic &&
                                      resolveAuthor(
                                        reply.entry.from,
                                        reply.entry.topic,
                                      ) === highlightTopic,
                                  )}
                                  authorTarget={resolveAuthor(
                                    reply.entry.from,
                                    reply.entry.topic,
                                  )}
                                  onToggle={() =>
                                    togglePost(reply.entry.seq)
                                  }
                                  onSelectAuthor={onSelect}
                                />
                              ))}
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="flow-empty-note">
                          没有匹配「{boardKindFilter}」的黑板消息
                        </div>
                      )}
                    </div>
                  ) : null}
                </div>
              </section>
            ) : null}
          </>
        )}
      </main>
    </div>
  );
}

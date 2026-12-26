// [INPUT]: 依赖 ../lib/canvas-layout 的 CanvasNode/CanvasEdge/CanvasStageHeader/CanvasSandboxZone 与贝塞尔和互评弧路径、../lib/canvas-dag 的任务状态与芯片解析、lucide-react 图标与 ../lib/utils 的 cn
// [OUTPUT]: 导出 CanvasDagBackdrop（阶段头与沙盒域框）、CanvasEdgeLayer（贝塞尔/互评弧/生命线 SVG 边层与标签）、CanvasTaskCard（黑板任务池节点卡）与 CanvasTopicChips（模式与可选轮次序号芯片）
// [POS]: dashboard/web/src/components 的画布拓扑与时序泳道专属渲染原子集，供 CanvasWorld 与 CanvasSwimlaneLayer 组合复用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { type PointerEvent as ReactPointerEvent } from "react";
import { CheckCircle2, CircleDot, UserRound } from "lucide-react";

import { taskStatusTone, topicModeChip } from "../lib/canvas-dag";
import {
  bezierEdgePath,
  peerArcPath,
  type CanvasEdge,
  type CanvasNode,
  type CanvasSandboxZone,
  type CanvasStageHeader,
} from "../lib/canvas-layout";
import { cn } from "../lib/utils";
import type { TopicSummary } from "../types";

type EdgeAnchor = Pick<CanvasNode, "x" | "y" | "width" | "height">;

export function CanvasDagBackdrop({
  stageHeaders,
  sandboxZones,
}: {
  stageHeaders: CanvasStageHeader[];
  sandboxZones: CanvasSandboxZone[];
}) {
  return (
    <>
      {sandboxZones.map((zone) => (
        <div
          key={zone.id}
          className={cn("canvas-sandbox-zone", `mode-${zone.mode}`)}
          data-canvas-sandbox-zone={zone.mode}
          data-canvas-zone-id={zone.id}
          style={{
            left: `${zone.x}px`,
            top: `${zone.y}px`,
            width: `${zone.width}px`,
            height: `${zone.height}px`,
          }}
        >
          <span className="canvas-sandbox-zone-label font-mono">{zone.label}</span>
        </div>
      ))}
      {stageHeaders.map((header) => (
        <div
          key={header.id}
          className="canvas-stage-header"
          data-canvas-stage-header={header.stage}
          data-canvas-stage-id={header.id}
          style={{
            left: `${header.x}px`,
            top: `${header.y}px`,
            width: `${header.width}px`,
            height: `${header.height}px`,
          }}
        >
          <span>{header.label}</span>
        </div>
      ))}
    </>
  );
}

export function CanvasEdgeLayer({
  edges,
  nodeMap,
  stageHeaders = [],
}: {
  edges: CanvasEdge[];
  nodeMap: Map<string, CanvasNode>;
  stageHeaders?: CanvasStageHeader[];
}) {
  const anchorMap = new Map<string, EdgeAnchor>();
  for (const node of nodeMap.values()) anchorMap.set(node.id, node);
  for (const header of stageHeaders) anchorMap.set(header.id, header);

  const peerArcCounts = new Map<string, number>();
  for (const edge of edges) {
    if (edge.kind !== "peer-arc") continue;
    const pairKey = [edge.fromId, edge.toId].sort().join("::");
    peerArcCounts.set(pairKey, (peerArcCounts.get(pairKey) || 0) + 1);
  }
  const peerArcCursor = new Map<string, number>();

  return (
    <svg className="canvas-edges-svg" overflow="visible" aria-hidden="true">
      {edges.map((edge) => {
        const from = anchorMap.get(edge.fromId);
        const to = anchorMap.get(edge.toId);
        if (!from || !to) return null;
        let d: string;
        let midX: number;
        let midY: number;
        if (edge.kind === "peer-arc") {
          const pairKey = [edge.fromId, edge.toId].sort().join("::");
          const total = peerArcCounts.get(pairKey) || 1;
          const idx = peerArcCursor.get(pairKey) || 0;
          peerArcCursor.set(pairKey, idx + 1);
          const curveOffset = total > 1 ? (idx - (total - 1) / 2) * 24 : 0;
          const arc = peerArcPath(from, to, curveOffset);
          d = arc.d;
          midX = arc.midX;
          midY = arc.midY;
        } else {
          d = bezierEdgePath(from, to);
          midX = Math.round((from.x + from.width + to.x) / 2);
          midY =
            Math.round(
              (from.y + from.height / 2 + to.y + to.height / 2) / 2,
            ) - 6;
        }
        return (
          <g key={edge.id} data-canvas-edge-group={edge.id}>
            <path
              d={d}
              data-canvas-edge={edge.id}
              data-canvas-edge-kind={edge.kind}
              className={cn(
                "canvas-edge",
                `kind-${edge.kind}`,
                `tone-${edge.tone}`,
                edge.animated && "is-animated",
                edge.dashed && "is-dashed",
              )}
            />
            {edge.label ? (
              <text
                className="canvas-edge-label font-mono"
                data-canvas-edge-label={edge.kind}
                x={midX}
                y={midY}
                textAnchor="middle"
              >
                {edge.label}
              </text>
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}

function shortOwnerLabel(owner: string | null | undefined): string {
  const raw = String(owner || "").trim();
  if (!raw) return "待认领";
  const dot = raw.lastIndexOf(".");
  if (dot >= 0 && dot < raw.length - 1) return raw.slice(dot + 1);
  return raw;
}

export function CanvasTaskCard({
  node,
  onPointerDown,
  onClick,
}: {
  node: CanvasNode;
  onPointerDown: (event: ReactPointerEvent<HTMLElement>, nodeId: string) => void;
  onClick: (node: CanvasNode) => void;
}) {
  const task = node.task!;
  const tone = taskStatusTone(task.status);
  const done = tone === "green";
  return (
    <article
      className={cn(
        "canvas-node is-task-node",
        `tone-${tone}`,
      )}
      style={{
        left: `${node.x}px`,
        top: `${node.y}px`,
        width: `${node.width}px`,
        minHeight: `${node.height}px`,
      }}
      data-canvas-interactive
      data-canvas-node={node.id}
      data-canvas-kind="task"
      data-canvas-task-id={task.id}
      data-canvas-task-status={task.status}
      onPointerDown={(event) => onPointerDown(event, node.id)}
      onClick={() => onClick(node)}
    >
      <div className="canvas-node-head">
        <span className="canvas-task-id font-mono">
          <span className={cn("canvas-task-dot", `tone-${tone}`)} />
          T#{task.id}
        </span>
        <span className="canvas-task-status font-mono">
          {done ? <CheckCircle2 className="h-3 w-3" /> : <CircleDot className="h-3 w-3" />}
          {task.status}
        </span>
      </div>
      <div className="canvas-node-title" title={task.title}>
        {task.title}
      </div>
      <div className="canvas-task-foot font-mono">
        <span className="canvas-task-owner" data-canvas-task-owner={task.owner || ""}>
          <UserRound className="h-2.5 w-2.5" />
          {shortOwnerLabel(task.owner)}
        </span>
        {Array.isArray(task.dependsOn) && task.dependsOn.length > 0 ? (
          <span className="canvas-task-deps">
            deps {task.dependsOn.map((dep) => `#${dep}`).join(" ")}
          </span>
        ) : null}
      </div>
    </article>
  );
}

export function CanvasTopicChips({
  topic,
  includeMode = true,
  roundIndex,
}: {
  topic: TopicSummary;
  includeMode?: boolean;
  roundIndex?: number;
}) {
  const modeChip = includeMode ? topicModeChip(topic) : null;
  const round = Math.max(
    1,
    roundIndex && roundIndex > 0 ? roundIndex : topic.turns || 1,
  );
  return (
    <>
      {modeChip ? (
        <span
          className={cn("canvas-role-chip", `mode-${modeChip.toLowerCase()}`)}
          data-canvas-mode-chip={modeChip}
        >
          {modeChip}
        </span>
      ) : null}
      <span
        className="canvas-round-chip"
        data-canvas-round-chip
        data-canvas-round-index={round}
      >
        R{round}
      </span>
    </>
  );
}

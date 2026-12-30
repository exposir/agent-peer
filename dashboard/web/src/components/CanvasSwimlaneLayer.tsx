// [INPUT]: 依赖 lucide-react 图标、../lib/canvas-layout 的图元与泳道类型、../lib/format 的状态标签/时间/模型名格式化、../lib/hierarchy 的短分支名、./CanvasDagOverlays 的边层/芯片与 ./ui/primitives 的 Badge
// [OUTPUT]: 导出 CanvasSwimlaneLayer 多轮生命线时序泳道世界层渲染器（按 Root/分支角色分行、可见泳道与已藏分支标题栏、带 model tooltip 与 agent · model 副标签的泳道头、含 agent · model 的节点标签、真实时间列轮次块 R1/R2、角色与状态芯片及生命线/因果连线）
// [POS]: dashboard/web/src/components 的无限画布泳道视图层，由 CanvasView 在 canvasVisualMode 为 swimlane 时替代 CanvasWorld 挂载
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { type PointerEvent as ReactPointerEvent } from "react";
import { Bot, Clock3, Radio, TriangleAlert } from "lucide-react";

import type { LatestEventMap } from "../hooks/use-latest-events";
import {
  type CanvasCluster,
  type CanvasEdge,
  type CanvasNode,
  type CanvasStageHeader,
  type CanvasSwimlaneRow,
} from "../lib/canvas-layout";
import {
  formatDuration,
  formatRelativeTime,
  shortModelName,
  statusLabel,
  statusTone,
  topicStatusLabel,
  topicStatusTone,
} from "../lib/format";
import { shortChildLabel } from "../lib/hierarchy";
import { cn } from "../lib/utils";
import type { TopicSummary } from "../types";
import {
  CanvasDagBackdrop,
  CanvasEdgeLayer,
  CanvasTopicChips,
} from "./CanvasDagOverlays";
import { Badge } from "./ui/primitives";

function nodeTimeText(topic: TopicSummary) {
  if (topic.status === "deadlock") {
    return `锁已建 ${formatDuration(topic.deadlock?.lockAgeSec)}`;
  }
  if (topic.status === "stalled") {
    return `日志 ${formatDuration(topic.running?.lastLogAgeSec)} 未动`;
  }
  if (topic.status === "running") {
    return formatDuration(topic.running?.elapsedSec);
  }
  return formatRelativeTime(topic.updatedAt);
}

export function CanvasSwimlaneLayer({
  viewport,
  visibleClusters,
  visibleEdges,
  visibleNodes,
  visibleLanes,
  visibleStageHeaders,
  nodeMap,
  selectedTopic,
  latestEvents,
  startClusterDrag,
  startNodeDrag,
  handleNodeClick,
}: {
  viewport: { x: number; y: number; scale: number };
  visibleClusters: CanvasCluster[];
  visibleEdges: CanvasEdge[];
  visibleNodes: CanvasNode[];
  visibleLanes: CanvasSwimlaneRow[];
  visibleStageHeaders: CanvasStageHeader[];
  nodeMap: Map<string, CanvasNode>;
  selectedTopic: string | null;
  latestEvents: LatestEventMap;
  startClusterDrag: (
    event: ReactPointerEvent<HTMLElement>,
    clusterId: string,
  ) => void;
  startNodeDrag: (
    event: ReactPointerEvent<HTMLElement>,
    nodeId: string,
  ) => void;
  handleNodeClick: (node: CanvasNode) => void;
}) {
  const laneCountByCluster = new Map<string, number>();
  for (const lane of visibleLanes) {
    laneCountByCluster.set(
      lane.clusterId,
      (laneCountByCluster.get(lane.clusterId) || 0) + 1,
    );
  }

  return (
    <div
      className="canvas-world canvas-swimlane-world"
      data-canvas-swimlane
      style={{
        transform: `translate3d(${viewport.x}px, ${viewport.y}px, 0) scale(${viewport.scale})`,
      }}
    >
      {visibleClusters.map((cluster) => {
        const tone = statusTone(cluster.rollup.effectiveStatus);
        const laneCount = laneCountByCluster.get(cluster.id) || 0;
        return (
          <section
            key={cluster.id}
            className={cn(
              "canvas-cluster",
              "canvas-swimlane-cluster",
              cluster.isLive && "is-live",
              `tone-${tone}`,
            )}
            data-canvas-cluster={cluster.id}
            style={{
              left: `${cluster.x}px`,
              top: `${cluster.y}px`,
              width: `${cluster.width}px`,
              height: `${cluster.height}px`,
            }}
          >
            <header
              className="canvas-cluster-head"
              data-canvas-interactive
              data-canvas-cluster-drag={cluster.id}
              title="拖拽标题栏可整组移动该编排簇"
              onPointerDown={(event) => startClusterDrag(event, cluster.id)}
            >
              <span
                className={cn(
                  "canvas-cluster-dot",
                  `tone-${tone}`,
                  cluster.rollup.effectiveStatus === "running" && "is-pulsing",
                )}
              />
              <span className="canvas-cluster-title">
                {cluster.root.displayTitle || cluster.root.name}
              </span>
              <span className="canvas-cluster-meta font-mono tabular">
                {laneCount} 路泳道
                {cluster.hiddenBranchCount > 0
                  ? ` · 已藏 ${cluster.hiddenBranchCount}`
                  : ""}
                {cluster.rollup.counts.running > 0
                  ? ` · ${cluster.rollup.counts.running} 运行中`
                  : ""}
              </span>
            </header>
          </section>
        );
      })}

      <CanvasDagBackdrop
        stageHeaders={visibleStageHeaders}
        sandboxZones={[]}
      />

      {visibleLanes.map((lane) => (
        <div
          key={lane.id}
          className={cn(
            "canvas-swimlane-lane",
            `role-${lane.roleLabel.toLowerCase()}`,
          )}
          data-canvas-swimlane-lane={lane.id}
          data-canvas-lane-role={lane.roleLabel}
          style={{
            left: `${lane.x}px`,
            top: `${lane.y}px`,
            width: `${lane.width}px`,
            height: `${lane.height}px`,
          }}
        >
          <header className="canvas-swimlane-head">
            <span
              className={cn(
                "canvas-swimlane-role font-mono",
                `role-${lane.roleLabel.toLowerCase()}`,
              )}
              data-canvas-lane-role-tag={lane.roleLabel}
            >
              {lane.roleLabel}
            </span>
            <span
              className="canvas-swimlane-title"
              title={
                lane.topic.model
                  ? `${lane.label}\n${lane.topic.agent || "?"} · ${lane.topic.model}`
                  : lane.label
              }
            >
              {lane.label}
            </span>
            <span
              className="canvas-swimlane-meta truncate font-mono"
              title={
                lane.topic.model
                  ? `${lane.topic.agent || "?"} · ${lane.topic.model}`
                  : undefined
              }
            >
              {lane.topic.model
                ? `${lane.topic.agent || "?"} · ${shortModelName(lane.topic.model)}`
                : lane.topic.agent || "?"}
            </span>
          </header>
        </div>
      ))}

      <CanvasEdgeLayer
        edges={visibleEdges}
        nodeMap={nodeMap}
        stageHeaders={visibleStageHeaders}
      />

      {visibleNodes.map((node) => {
        const topic = node.topic;
        if (!topic) return null;
        const isRoot = node.kind === "root" || node.kind === "host";
        const tone = topicStatusTone(topic);
        const badgeTone = isRoot && node.rollup
          ? statusTone(node.rollup.effectiveStatus)
          : tone;
        const isQueued =
          topic.status === "running" &&
          topic.running?.phase === "queue_resources";
        const isSelected = selectedTopic === topic.name;
        const latest = latestEvents[topic.name];
        const latestText = latest
          ? latest.title || latest.detail || latest.kind
          : null;
        const title =
          topic.displayTitle ||
          (isRoot ? topic.name : shortChildLabel(topic.name, node.clusterId));
        const chips = (
          <CanvasTopicChips
            topic={topic}
            includeMode={!isRoot}
            roundIndex={node.roundIndex}
          />
        );

        return (
          <article
            key={node.id}
            className={cn(
              "canvas-node",
              "is-swimlane-node",
              isRoot ? "is-root-node" : "is-child-node",
              `tone-${tone}`,
              isSelected && "is-selected",
            )}
            style={{
              left: `${node.x}px`,
              top: `${node.y}px`,
              width: `${node.width}px`,
              minHeight: `${node.height}px`,
            }}
            data-canvas-interactive
            data-canvas-node={node.id}
            data-canvas-kind={node.kind}
            data-canvas-round-index={node.roundIndex ?? 1}
            data-canvas-swimlane-node
            onPointerDown={(event) => startNodeDrag(event, node.id)}
            onClick={() => handleNodeClick(node)}
          >
            <div className="canvas-node-head">
              <div className="flex min-w-0 items-center gap-1.5">
                {topic.status === "running" && !isQueued ? (
                  <span className="running-pulse" />
                ) : null}
                <Badge tone={isQueued ? "blue" : badgeTone} mono>
                  {(topic.status === "deadlock" || topic.status === "stalled") && (
                    <TriangleAlert className="h-2.5 w-2.5" />
                  )}
                  {isQueued
                    ? topic.running?.uses.length
                      ? `等资源 ${topic.running.uses.join(",")}`
                      : "排队中"
                    : isRoot && node.rollup
                      ? statusLabel(node.rollup.effectiveStatus)
                      : topicStatusLabel(topic)}
                </Badge>
              </div>
              {chips ? (
                <div className="flex shrink-0 items-center gap-1">{chips}</div>
              ) : null}
            </div>

            <div
              className="canvas-node-agent font-mono"
              title={
                topic.model
                  ? `${topic.agent || "?"} · ${topic.model}`
                  : topic.agent || undefined
              }
            >
              <Bot className="h-3 w-3 shrink-0" />
              <span className="min-w-0 truncate">
                {topic.model
                  ? `${topic.agent || "?"} · ${shortModelName(topic.model)}`
                  : topic.agent || "?"}
              </span>
            </div>

            <div className="canvas-node-title" title={`${title}\n${topic.name}`}>
              {title}
            </div>

            {latestText ? (
              <div className="canvas-node-live font-mono" title={latestText}>
                <Radio className="h-2.5 w-2.5 shrink-0 text-[var(--green)]" />
                <span>{latestText}</span>
              </div>
            ) : topic.displaySummary ? (
              <p className="canvas-node-summary">{topic.displaySummary}</p>
            ) : null}

            <div className="canvas-node-foot font-mono tabular">
              <span className="foot-chip">
                <Clock3 className="h-2.5 w-2.5" />
                {nodeTimeText(topic)}
              </span>
              {topic.worktreeBranch ? (
                <span className="foot-chip" title={topic.worktreeBranch}>
                  <span className="min-w-0 truncate">
                    {shortChildLabel(topic.worktreeBranch, topic.name)}
                  </span>
                </span>
              ) : null}
            </div>
          </article>
        );
      })}
    </div>
  );
}

// [INPUT]: 依赖 lucide-react 图标、../lib/canvas-layout 图元类型与执行态势判定、../lib/canvas-dag 任务状态色调、../lib/format 状态与模型名格式化、./CanvasDagOverlays 的边层/域框/任务卡/芯片与 ./ui/primitives 的 Badge
// [OUTPUT]: 导出 CanvasWorld（GPU 世界层簇框、可见节点与已藏分支标题栏、含 agent · model 标签的节点卡、阶段与沙盒域背景、SVG 贝塞尔/互评弧边层、任务池节点卡与 SHARED BOARD 三态徽标）、CanvasMinimap 与 CanvasHud 视口控件
// [POS]: dashboard/web/src/components 的无限画布空间拓扑渲染视图层，由 CanvasView 注入裁剪后的可见图元与拖拽回调
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { type PointerEvent as ReactPointerEvent } from "react";
import {
  Bot,
  Clock3,
  Coins,
  Cpu,
  Database,
  FolderGit2,
  GitBranch,
  LayoutGrid,
  Map as MapIcon,
  Maximize2,
  Minus,
  Plus,
  Radio,
  TriangleAlert,
  Waypoints,
} from "lucide-react";

import type { LatestEventMap } from "../hooks/use-latest-events";
import { taskStatusTone } from "../lib/canvas-dag";
import {
  isExecutingFamilyStatus,
  type CanvasCluster,
  type CanvasEdge,
  type CanvasGraph,
  type CanvasNode,
  type CanvasSandboxZone,
  type CanvasStageHeader,
} from "../lib/canvas-layout";
import {
  formatDuration,
  formatRelativeTime,
  shortModelName,
  statusLabel,
  statusTone,
  topicStatusLabel,
  topicStatusTone,
  truncateMiddle,
} from "../lib/format";
import { shortChildLabel } from "../lib/hierarchy";
import { formatCostUsd, formatTokens } from "../lib/orchestration";
import { cn } from "../lib/utils";
import type { TopicSummary } from "../types";
import {
  CanvasDagBackdrop,
  CanvasEdgeLayer,
  CanvasTaskCard,
  CanvasTopicChips,
} from "./CanvasDagOverlays";
import { Badge } from "./ui/primitives";

export const MINIMAP_W = 192;
export const MINIMAP_H = 122;

export interface CanvasMinimapModel {
  minX: number;
  minY: number;
  ratio: number;
  offsetX: number;
  offsetY: number;
  toMiniX: (wx: number) => number;
  toMiniY: (wy: number) => number;
  viewRect: { x: number; y: number; w: number; h: number };
}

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

export function CanvasWorld({
  viewport,
  visibleClusters,
  visibleEdges,
  visibleNodes,
  visibleStageHeaders = [],
  visibleSandboxZones = [],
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
  visibleStageHeaders?: CanvasStageHeader[];
  visibleSandboxZones?: CanvasSandboxZone[];
  nodeMap: Map<string, CanvasNode>;
  selectedTopic: string | null;
  latestEvents: LatestEventMap;
  startClusterDrag: (event: ReactPointerEvent<HTMLElement>, clusterId: string) => void;
  startNodeDrag: (event: ReactPointerEvent<HTMLElement>, nodeId: string) => void;
  handleNodeClick: (node: CanvasNode) => void;
}) {
  return (
        <div
          className="canvas-world"
          style={{
            transform: `translate3d(${viewport.x}px, ${viewport.y}px, 0) scale(${viewport.scale})`,
          }}
        >
          {/* Cluster Group Frames */}
          {visibleClusters.map((cluster: CanvasCluster) => {
            const tone = statusTone(cluster.rollup.effectiveStatus);
            const usage = cluster.rollup.usage;
            const visibleBranches = Math.max(
              0,
              cluster.rollup.descendants.length - cluster.hiddenBranchCount,
            );
            return (
              <section
                key={cluster.id}
                className={cn(
                  "canvas-cluster",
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
                      cluster.rollup.effectiveStatus === "running" &&
                        "is-pulsing",
                    )}
                  />
                  <span className="canvas-cluster-title">
                    {cluster.root.displayTitle || cluster.root.name}
                  </span>
                  <span className="canvas-cluster-meta font-mono tabular">
                    {cluster.isSyntheticHost
                      ? `主 + ${visibleBranches} 子任务`
                      : cluster.rollup.counts.total > 0
                        ? `${visibleBranches + 1} 节点`
                        : "单节点"}
                    {cluster.hiddenBranchCount > 0
                      ? ` · 已藏 ${cluster.hiddenBranchCount}`
                      : ""}
                    {cluster.rollup.counts.running > 0
                      ? ` · ${cluster.rollup.counts.running} 运行中`
                      : ""}
                    {usage && usage.costUsd > 0
                      ? ` · ${formatCostUsd(usage.costUsd)}`
                      : ""}
                  </span>
                </header>
              </section>
            );
          })}

          <CanvasDagBackdrop
            stageHeaders={visibleStageHeaders}
            sandboxZones={visibleSandboxZones}
          />

          <CanvasEdgeLayer
            edges={visibleEdges}
            nodeMap={nodeMap}
            stageHeaders={visibleStageHeaders}
          />

          {/* Draggable Orchestration Nodes */}
          {visibleNodes.map((node) => {
            if (node.kind === "task" && node.task) {
              return (
                <CanvasTaskCard
                  key={node.id}
                  node={node}
                  onPointerDown={startNodeDrag}
                  onClick={handleNodeClick}
                />
              );
            }

            if (node.kind === "host" && node.topic && node.rollup) {
              const hostTopic = node.topic;
              const tone = statusTone(node.rollup.effectiveStatus);
              const usage = node.rollup.usage;
              const isSelected = Boolean(
                selectedTopic &&
                  node.rollup.descendants.some((d) => d.name === selectedTopic),
              );
              return (
                <article
                  key={node.id}
                  className={cn(
                    "canvas-node is-host-node",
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
                  data-canvas-kind="host"
                  onPointerDown={(event) => startNodeDrag(event, node.id)}
                  onClick={() => handleNodeClick(node)}
                >
                  <div className="canvas-node-head">
                    <span className="canvas-host-tag font-mono">
                      <Waypoints className="h-3 w-3" />
                      HOST AGENT
                    </span>
                    <Badge
                      tone={node.rollup.counts.running > 0 ? "green" : tone}
                      mono
                    >
                      <GitBranch className="h-2.5 w-2.5" />
                      {node.rollup.counts.running > 0
                        ? `${node.rollup.counts.running}/${node.rollup.counts.total}`
                        : `${node.rollup.counts.total} 路`}
                    </Badge>
                  </div>
                  <div
                    className="canvas-node-title"
                    title={hostTopic.displayTitle || hostTopic.name}
                  >
                    {hostTopic.displayTitle || hostTopic.name}
                  </div>
                  {hostTopic.displaySummary ? (
                    <p className="canvas-node-summary">
                      {hostTopic.displaySummary}
                    </p>
                  ) : null}
                  <div className="canvas-node-foot font-mono tabular">
                    {node.rollup.totalRunningProcs > 0 ? (
                      <span className="foot-chip">
                        <Cpu className="h-2.5 w-2.5" />
                        {node.rollup.totalRunningProcs}
                      </span>
                    ) : null}
                    {hostTopic.repoName ? (
                      <span className="foot-chip">
                        <FolderGit2 className="h-2.5 w-2.5" />
                        {truncateMiddle(hostTopic.repoName, 16)}
                      </span>
                    ) : null}
                    {usage && (usage.totalTokens > 0 || usage.costUsd > 0) ? (
                      <span className="foot-chip">
                        <Coins className="h-2.5 w-2.5" />
                        {formatTokens(usage.totalTokens)} ·{" "}
                        {formatCostUsd(usage.costUsd)}
                      </span>
                    ) : null}
                  </div>
                </article>
              );
            }

            if (node.kind === "board" && node.topic && node.rollup) {
              const bs = node.topic.boardSummary;
              const convergeState = bs?.convergeState;
              const converged =
                Boolean(bs?.converged) || convergeState === "converged";
              const boardBadge = converged
                ? { tone: "green" as const, label: "已收敛" }
                : isExecutingFamilyStatus(node.rollup.effectiveStatus) ||
                    convergeState === "pending"
                  ? { tone: "neutral" as const, label: "协作中" }
                  : { tone: "neutral" as const, label: "已归档" };
              const posts = bs?.posts ?? 0;
              const tasksTotal = bs?.tasksTotal ?? 0;
              const tasksDone = bs?.tasksDone ?? 0;
              const isSelected = selectedTopic === node.clusterId;
              return (
                <article
                  key={node.id}
                  className={cn(
                    "canvas-node is-board-hub",
                    converged && "is-converged",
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
                  onPointerDown={(event) => startNodeDrag(event, node.id)}
                  onClick={() => handleNodeClick(node)}
                >
                  <div className="canvas-node-head">
                    <span className="canvas-hub-tag font-mono">
                      <Database className="h-3 w-3" />
                      SHARED BOARD
                    </span>
                    <Badge tone={boardBadge.tone} mono>
                      {boardBadge.label}
                    </Badge>
                  </div>
                  <div className="canvas-hub-stats font-mono tabular">
                    <strong>{posts}</strong> posts
                    <span className="canvas-hub-sep">·</span>
                    tasks{" "}
                    <strong>
                      {tasksDone}/{tasksTotal}
                    </strong>
                  </div>
                  <div className="canvas-node-foot font-mono">
                    <span>
                      {node.rollup.counts.merged > 0
                        ? `${node.rollup.counts.merged} 已合入`
                        : `${node.rollup.counts.done}/${node.rollup.counts.total} 完成`}
                    </span>
                    {node.rollup.counts.failed > 0 ? (
                      <span className="text-[var(--red)]">
                        {node.rollup.counts.failed} 失败
                      </span>
                    ) : null}
                  </div>
                </article>
              );
            }

            const topic = node.topic!;
            const isRoot = node.kind === "root";
            const effectiveStatus =
              isRoot && node.rollup ? node.rollup.effectiveStatus : topic.status;
            const useOwnReason = !isRoot || effectiveStatus === topic.status;
            const tone = useOwnReason
              ? topicStatusTone(topic)
              : statusTone(effectiveStatus);
            const isQueued =
              effectiveStatus === "running" &&
              topic.running?.phase === "queue_resources";
            const isSelected = selectedTopic === topic.name;
            const latest = latestEvents[topic.name];
            const latestText = latest
              ? latest.title || latest.detail || latest.kind
              : null;
            const title =
              topic.displayTitle ||
              (isRoot
                ? topic.name
                : shortChildLabel(topic.name, node.clusterId));
            const usage = isRoot && node.rollup ? node.rollup.usage : topic.usage;
            const procCount =
              isRoot && node.rollup && node.rollup.descendants.length > 0
                ? node.rollup.totalRunningProcs
                : topic.running?.children.length || 0;

            return (
              <article
                key={node.id}
                className={cn(
                  "canvas-node",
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
                onPointerDown={(event) => startNodeDrag(event, node.id)}
                onClick={() => handleNodeClick(node)}
              >
                <div className="canvas-node-head">
                  <div className="flex min-w-0 items-center gap-1.5">
                    {effectiveStatus === "running" && !isQueued ? (
                      <span className="running-pulse" />
                    ) : null}
                    <Badge tone={isQueued ? "blue" : tone} mono>
                      {(effectiveStatus === "deadlock" ||
                        effectiveStatus === "stalled") && (
                        <TriangleAlert className="h-2.5 w-2.5" />
                      )}
                      {isQueued
                        ? topic.running?.uses.length
                          ? `等资源 ${topic.running.uses.join(",")}`
                          : "排队中"
                        : useOwnReason
                          ? topicStatusLabel(topic)
                          : statusLabel(effectiveStatus)}
                    </Badge>
                    {isRoot && node.rollup && node.rollup.counts.total > 0 ? (
                      <Badge
                        tone={
                          node.rollup.counts.running > 0 ? "green" : "neutral"
                        }
                        mono
                      >
                        <GitBranch className="h-2.5 w-2.5" />
                        {node.rollup.counts.running > 0
                          ? `${node.rollup.counts.running}/${node.rollup.counts.total}`
                          : node.rollup.counts.total}
                      </Badge>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <CanvasTopicChips topic={topic} includeMode={!isRoot} />
                  </div>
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
                  {procCount > 0 ? (
                    <span className="foot-chip">
                      <Cpu className="h-2.5 w-2.5" />
                      {procCount}
                    </span>
                  ) : null}
                  {topic.repoName ? (
                    <span className="foot-chip">
                      <FolderGit2 className="h-2.5 w-2.5" />
                      {truncateMiddle(topic.repoName, 14)}
                    </span>
                  ) : null}
                  {usage &&
                  (usage.totalTokens > 0 || usage.costUsd > 0) ? (
                    <span className="foot-chip">
                      <Coins className="h-2.5 w-2.5" />
                      {formatTokens(usage.totalTokens)} ·{" "}
                      {formatCostUsd(usage.costUsd)}
                    </span>
                  ) : null}
                </div>
              </article>
            );
          })}
        </div>
  );
}

export function CanvasChrome({
  graph,
  showMinimap,
  minimap,
  zoomPercent,
  hasManualOffsets,
  handleMinimapClick,
  zoomBy,
  resetScale,
  fitView,
  toggleMinimap,
  resetLayout,
}: {
  graph: CanvasGraph;
  showMinimap: boolean;
  minimap: CanvasMinimapModel | null;
  zoomPercent: number;
  hasManualOffsets: boolean;
  handleMinimapClick: (event: ReactPointerEvent<SVGSVGElement>) => void;
  zoomBy: (factor: number) => void;
  resetScale: () => void;
  fitView: () => void;
  toggleMinimap: () => void;
  resetLayout: () => void;
}) {
  return (
    <>
      {/* Interactive Minimap */}
      {showMinimap && minimap ? (
        <div
          className="canvas-minimap"
          data-canvas-interactive
          data-canvas-minimap
          onPointerDown={(event) => event.stopPropagation()}
        >
          <svg
            width={MINIMAP_W}
            height={MINIMAP_H}
            onPointerDown={handleMinimapClick}
          >
            {graph.clusters.map((cluster) => (
              <rect
                key={cluster.id}
                x={minimap.toMiniX(cluster.x)}
                y={minimap.toMiniY(cluster.y)}
                width={Math.max(4, cluster.width * minimap.ratio)}
                height={Math.max(4, cluster.height * minimap.ratio)}
                rx={3}
                className="canvas-minimap-cluster"
              />
            ))}
            {graph.nodes.map((node) => {
              const tone =
                node.kind === "board"
                  ? "blue"
                  : node.kind === "task" && node.task
                    ? taskStatusTone(node.task.status)
                    : node.topic
                      ? topicStatusTone(node.topic)
                      : statusTone("idle");
              return (
                <rect
                  key={node.id}
                  x={minimap.toMiniX(node.x)}
                  y={minimap.toMiniY(node.y)}
                  width={Math.max(3, node.width * minimap.ratio)}
                  height={Math.max(2, node.height * minimap.ratio)}
                  rx={1.5}
                  className={cn("canvas-minimap-node", `tone-${tone}`)}
                />
              );
            })}
            <rect
              x={minimap.viewRect.x}
              y={minimap.viewRect.y}
              width={minimap.viewRect.w}
              height={minimap.viewRect.h}
              rx={2}
              className="canvas-minimap-viewport"
            />
          </svg>
        </div>
      ) : null}

      {/* Bottom-Right Issueboard-Style Zoom / Fit / Map / Auto HUD */}
      <div
        className="canvas-hud"
        data-canvas-interactive
        data-canvas-hud
        onPointerDown={(event) => event.stopPropagation()}
      >
        <button
          type="button"
          className="canvas-hud-btn"
          aria-label="缩小画布"
          data-canvas-action="zoom-out"
          onClick={() => zoomBy(0.84)}
        >
          <Minus className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          className="canvas-hud-zoom font-mono tabular"
          aria-label="重置缩放为 100%"
          data-canvas-action="zoom-reset"
          onClick={resetScale}
        >
          {zoomPercent}%
        </button>
        <button
          type="button"
          className="canvas-hud-btn"
          aria-label="放大画布"
          data-canvas-action="zoom-in"
          onClick={() => zoomBy(1.18)}
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
        <span className="canvas-hud-sep" aria-hidden="true" />
        <button
          type="button"
          className="canvas-hud-text"
          data-canvas-action="fit"
          title="自适应缩放居中所有编排簇"
          onClick={fitView}
        >
          <Maximize2 className="h-3 w-3" />
          Fit
        </button>
        <button
          type="button"
          className={cn("canvas-hud-text", showMinimap && "is-active")}
          data-canvas-action="map"
          aria-pressed={showMinimap}
          title="显示/隐藏缩略小地图"
          onClick={toggleMinimap}
        >
          <MapIcon className="h-3 w-3" />
          Map
        </button>
        <button
          type="button"
          className={cn("canvas-hud-text", hasManualOffsets && "is-dirty")}
          data-canvas-action="auto"
          title="清除手动摆位并恢复自动 DAG 排版"
          onClick={resetLayout}
        >
          <LayoutGrid className="h-3 w-3" />
          Auto
        </button>
      </div>
    </>
  );
}

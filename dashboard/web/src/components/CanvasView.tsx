// [INPUT]: 依赖 ../lib/canvas-layout 布局引擎、../store/use-dashboard-store 全局筛选状态与 ./CanvasWorld 渲染子组件
// [OUTPUT]: 导出 CanvasView 无限编排画布容器（驱动平移缩放、视口裁剪、惰性指针捕获拖拽、小地图投影与运行/待合入状态文案）
// [POS]: dashboard/web/src/components 的第三视图主入口，与 BoardView、TreeView 并列挂载于 Dashboard 主舞台
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Activity, History, Sparkles } from "lucide-react";

import type { LatestEventMap } from "../hooks/use-latest-events";
import {
  buildCanvasGraph,
  computeFitViewport,
  type CanvasMode,
  type CanvasNode,
  type PointOffset,
} from "../lib/canvas-layout";
import { cn } from "../lib/utils";
import { useDashboardStore } from "../store/use-dashboard-store";
import type { ScopeState, TopicSummary } from "../types";
import {
  CanvasChrome,
  CanvasWorld,
  MINIMAP_H,
  MINIMAP_W,
} from "./CanvasWorld";
import { Button } from "./ui/primitives";

const MIN_SCALE = 0.2;
const MAX_SCALE = 1.8;
const DRAG_THRESHOLD_PX = 6;

interface ViewportTransform {
  x: number;
  y: number;
  scale: number;
}

type DragSession =
  | {
      kind: "pan";
      pointerId: number;
      startClientX: number;
      startClientY: number;
      originX: number;
      originY: number;
      moved: boolean;
    }
  | {
      kind: "node";
      pointerId: number;
      nodeId: string;
      startClientX: number;
      startClientY: number;
      originOffset: PointOffset;
      moved: boolean;
    }
  | {
      kind: "cluster";
      pointerId: number;
      clusterId: string;
      startClientX: number;
      startClientY: number;
      originOffset: PointOffset;
      moved: boolean;
    };

function clampScale(next: number) {
  return Math.max(MIN_SCALE, Math.min(MAX_SCALE, Number(next.toFixed(3))));
}

export function CanvasView({
  topics,
  scopes,
  latestEvents,
  onSelect,
  onSelectChild,
}: {
  topics: TopicSummary[];
  scopes?: ScopeState[];
  latestEvents: LatestEventMap;
  onSelect: (name: string) => void;
  onSelectChild?: (
    rootName: string,
    childName: string,
    fullPath?: string[],
  ) => void;
}) {
  const filters = useDashboardStore((state) => state.filters);
  const boardScope = useDashboardStore((state) => state.boardScope);
  const selectedTopic = useDashboardStore((state) => state.selectedTopic);
  const canvasMode = useDashboardStore((state) => state.canvasMode);
  const setCanvasMode = useDashboardStore((state) => state.setCanvasMode);

  const stageRef = useRef<HTMLDivElement>(null);
  const [stageSize, setStageSize] = useState({ width: 960, height: 640 });
  const [viewport, setViewport] = useState<ViewportTransform>({
    x: 48,
    y: 64,
    scale: 1,
  });
  const [showMinimap, setShowMinimap] = useState(true);
  const [nodeOffsets, setNodeOffsets] = useState<Record<string, PointOffset>>(
    {},
  );
  const [clusterOffsets, setClusterOffsets] = useState<
    Record<string, PointOffset>
  >({});
  const [pinnedClusterOrder, setPinnedClusterOrder] = useState<string[]>([]);
  const [isPanning, setIsPanning] = useState(false);

  const dragRef = useRef<DragSession | null>(null);
  const suppressClickRef = useRef(false);
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  const autoFittedModeRef = useRef<string | null>(null);

  const graph = useMemo(
    () =>
      buildCanvasGraph(topics, filters, {
        mode: canvasMode,
        boardScope,
        scopes,
        recentLimit: 12,
        pinnedClusterOrder,
        nodeOffsets,
        clusterOffsets,
      }),
    [
      boardScope,
      canvasMode,
      clusterOffsets,
      filters,
      nodeOffsets,
      pinnedClusterOrder,
      scopes,
      topics,
    ],
  );

  // Pin each cluster's spatial slot once it appears so live SSE updates never
  // reshuffle existing clusters while newly spawned ones append cleanly.
  useEffect(() => {
    const visibleIds = graph.clusters.map((cluster) => cluster.id);
    if (visibleIds.length === 0) return;
    setPinnedClusterOrder((prev) => {
      const visibleSet = new Set(visibleIds);
      const retained = prev.filter((id) => visibleSet.has(id));
      const retainedSet = new Set(retained);
      const additions = visibleIds.filter((id) => !retainedSet.has(id));
      const next = [...retained, ...additions];
      if (
        next.length === prev.length &&
        next.every((id, idx) => id === prev[idx])
      ) {
        return prev;
      }
      return next;
    });
  }, [graph.clusters]);

  const nodeMap = useMemo(
    () => new Map(graph.nodes.map((node) => [node.id, node])),
    [graph.nodes],
  );

  // O(visible) Viewport Culling for dense canvases (>64 nodes): unmounts off-screen
  // cards/clusters/edges outside a generous 450px screen overscan margin while
  // keeping small graphs, selected nodes, and the full minimap 100% intact.
  const { visibleClusters, visibleNodes, visibleEdges } = useMemo(() => {
    const shouldCull =
      graph.nodes.length > 64 &&
      stageSize.width > 0 &&
      stageSize.height > 0 &&
      viewport.scale > 0;
    if (!shouldCull) {
      return {
        visibleClusters: graph.clusters,
        visibleNodes: graph.nodes,
        visibleEdges: graph.edges,
      };
    }
    const marginPx = 450;
    const minX = (-viewport.x - marginPx) / viewport.scale;
    const maxX = (stageSize.width - viewport.x + marginPx) / viewport.scale;
    const minY = (-viewport.y - marginPx) / viewport.scale;
    const maxY = (stageSize.height - viewport.y + marginPx) / viewport.scale;
    const intersects = (box: {
      x: number;
      y: number;
      width: number;
      height: number;
    }) =>
      box.x + box.width >= minX &&
      box.x <= maxX &&
      box.y + box.height >= minY &&
      box.y <= maxY;

    const clusters = graph.clusters.filter(intersects);
    const visibleNodeIds = new Set<string>();
    const nodes = graph.nodes.filter((node) => {
      const keep =
        intersects(node) ||
        (selectedTopic !== null && node.topic?.name === selectedTopic);
      if (keep) visibleNodeIds.add(node.id);
      return keep;
    });
    const edges = graph.edges.filter(
      (edge) =>
        visibleNodeIds.has(edge.fromId) || visibleNodeIds.has(edge.toId),
    );
    return {
      visibleClusters: clusters,
      visibleNodes: nodes,
      visibleEdges: edges,
    };
  }, [
    graph.clusters,
    graph.edges,
    graph.nodes,
    selectedTopic,
    stageSize.height,
    stageSize.width,
    viewport.scale,
    viewport.x,
    viewport.y,
  ]);

  const fitView = useCallback(() => {
    const el = stageRef.current;
    const width = el?.clientWidth || stageSize.width;
    const height = el?.clientHeight || stageSize.height;
    setViewport(computeFitViewport(graph.bounds, width, height));
  }, [graph.bounds, stageSize.height, stageSize.width]);

  const resetLayout = useCallback(() => {
    setNodeOffsets({});
    setClusterOffsets({});
    setPinnedClusterOrder([]);
    const fresh = buildCanvasGraph(topics, filters, {
      mode: canvasMode,
      boardScope,
      scopes,
      recentLimit: 12,
    });
    const el = stageRef.current;
    const width = el?.clientWidth || stageSize.width;
    const height = el?.clientHeight || stageSize.height;
    setViewport(computeFitViewport(fresh.bounds, width, height));
  }, [
    boardScope,
    canvasMode,
    filters,
    scopes,
    stageSize.height,
    stageSize.width,
    topics,
  ]);

  const zoomBy = useCallback(
    (factor: number, anchor?: { x: number; y: number }) => {
      setViewport((prev) => {
        const nextScale = clampScale(prev.scale * factor);
        if (nextScale === prev.scale) return prev;
        const cx = anchor ? anchor.x : stageSize.width / 2;
        const cy = anchor ? anchor.y : stageSize.height / 2;
        const worldX = (cx - prev.x) / prev.scale;
        const worldY = (cy - prev.y) / prev.scale;
        return {
          scale: nextScale,
          x: Math.round(cx - worldX * nextScale),
          y: Math.round(cy - worldY * nextScale),
        };
      });
    },
    [stageSize.height, stageSize.width],
  );

  // Measure canvas viewport dynamically
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const update = () => {
      if (el.clientWidth > 0 && el.clientHeight > 0) {
        setStageSize((prev) =>
          Math.abs(prev.width - el.clientWidth) > 2 ||
          Math.abs(prev.height - el.clientHeight) > 2
            ? { width: el.clientWidth, height: el.clientHeight }
            : prev,
        );
      }
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Auto-fit once per mode/scope transition when clusters become available
  useEffect(() => {
    if (graph.clusters.length === 0) return;
    const key = `${canvasMode}:${boardScope}`;
    if (autoFittedModeRef.current === key) return;
    autoFittedModeRef.current = key;
    const el = stageRef.current;
    const width = el?.clientWidth || stageSize.width;
    const height = el?.clientHeight || stageSize.height;
    setViewport(computeFitViewport(graph.bounds, width, height));
  }, [
    boardScope,
    canvasMode,
    graph.bounds,
    graph.clusters.length,
    stageSize.height,
    stageSize.width,
  ]);

  // Native non-passive wheel handler for trackpad pinch-zoom and 2D pan
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (event.ctrlKey || event.metaKey) {
        const rect = el.getBoundingClientRect();
        const factor = Math.exp(-event.deltaY * 0.008);
        zoomBy(factor, {
          x: event.clientX - rect.left,
          y: event.clientY - rect.top,
        });
      } else {
        setViewport((prev) => ({
          ...prev,
          x: Math.round(prev.x - event.deltaX),
          y: Math.round(prev.y - event.deltaY),
        }));
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomBy]);

  // Fallback cleanup if pointer releases outside stage before crossing drag threshold
  useEffect(() => {
    const clearDrag = () => {
      if (dragRef.current && !dragRef.current.moved) {
        dragRef.current = null;
        setIsPanning(false);
      }
    };
    window.addEventListener("pointerup", clearDrag);
    window.addEventListener("pointercancel", clearDrag);
    return () => {
      window.removeEventListener("pointerup", clearDrag);
      window.removeEventListener("pointercancel", clearDrag);
    };
  }, []);

  function startPan(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0 && event.button !== 1) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("[data-canvas-interactive]")) return;
    dragRef.current = {
      kind: "pan",
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      originX: viewportRef.current.x,
      originY: viewportRef.current.y,
      moved: false,
    };
    setIsPanning(true);
  }

  function startNodeDrag(
    event: ReactPointerEvent<HTMLElement>,
    nodeId: string,
  ) {
    if (event.button !== 0) return;
    event.stopPropagation();
    const origin = nodeOffsets[nodeId] || { dx: 0, dy: 0 };
    dragRef.current = {
      kind: "node",
      pointerId: event.pointerId,
      nodeId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      originOffset: origin,
      moved: false,
    };
  }

  function startClusterDrag(
    event: ReactPointerEvent<HTMLElement>,
    clusterId: string,
  ) {
    if (event.button !== 0) return;
    event.stopPropagation();
    const origin = clusterOffsets[clusterId] || { dx: 0, dy: 0 };
    dragRef.current = {
      kind: "cluster",
      pointerId: event.pointerId,
      clusterId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      originOffset: origin,
      moved: false,
    };
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const rawDx = event.clientX - drag.startClientX;
    const rawDy = event.clientY - drag.startClientY;
    if (!drag.moved) {
      if (Math.hypot(rawDx, rawDy) < DRAG_THRESHOLD_PX) {
        return;
      }
      drag.moved = true;
      // Lazily capture the pointer ONLY once real drag begins so native click
      // events on child cards are never retargeted/swallowed by Chromium!
      try {
        stageRef.current?.setPointerCapture?.(event.pointerId);
      } catch {
        // ignore synthetic/unattached pointer ids
      }
    }

    if (drag.kind === "pan") {
      setViewport((prev) => ({
        ...prev,
        x: Math.round(drag.originX + rawDx),
        y: Math.round(drag.originY + rawDy),
      }));
      return;
    }

    const scale = viewportRef.current.scale || 1;
    const worldDx = Math.round(rawDx / scale);
    const worldDy = Math.round(rawDy / scale);

    if (drag.kind === "node") {
      setNodeOffsets((prev) => ({
        ...prev,
        [drag.nodeId]: {
          dx: drag.originOffset.dx + worldDx,
          dy: drag.originOffset.dy + worldDy,
        },
      }));
      return;
    }

    if (drag.kind === "cluster") {
      setClusterOffsets((prev) => ({
        ...prev,
        [drag.clusterId]: {
          dx: drag.originOffset.dx + worldDx,
          dy: drag.originOffset.dy + worldDy,
        },
      }));
    }
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (drag.moved) {
      suppressClickRef.current = true;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 60);
    }
    dragRef.current = null;
    setIsPanning(false);
    try {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    } catch {
      // ignore if capture was already released
    }
  }

  function handleNodeClick(node: CanvasNode) {
    if (suppressClickRef.current) return;
    if (node.kind === "host") {
      if (node.targetTopicName) onSelect(node.targetTopicName);
      return;
    }
    if (node.isSyntheticHost) {
      if (node.topic) onSelect(node.topic.name);
      return;
    }
    if (node.kind === "child" && node.topic && onSelectChild) {
      onSelectChild(node.clusterId, node.topic.name, node.routePath);
      return;
    }
    onSelect(node.clusterId);
  }

  function switchMode(next: CanvasMode) {
    if (next === canvasMode) return;
    autoFittedModeRef.current = null;
    setPinnedClusterOrder([]);
    setCanvasMode(next);
  }

  const hasManualOffsets =
    Object.keys(nodeOffsets).length > 0 ||
    Object.keys(clusterOffsets).length > 0;
  const gridSpacing = Math.max(12, Math.round(24 * viewport.scale));
  const zoomPercent = Math.round(viewport.scale * 100);
  const runningClusters = graph.counts.runningClusters ?? 0;
  const pendingClusters = graph.counts.pendingClusters ?? 0;
  const activeRunLabel =
    runningClusters > 0 && pendingClusters > 0
      ? "运行/待合入"
      : runningClusters > 0
        ? "实时运行"
        : pendingClusters > 0
          ? "待合入"
          : "实时运行";
  const activeRunTone =
    runningClusters > 0
      ? "running"
      : pendingClusters > 0
        ? "pending"
        : "idle";

  // Minimap coordinate mapping
  const minimap = useMemo(() => {
    if (graph.clusters.length === 0) return null;
    const pad = 80;
    const minX = graph.bounds.minX - pad;
    const minY = graph.bounds.minY - pad;
    const spanW = Math.max(1, graph.bounds.width + pad * 2);
    const spanH = Math.max(1, graph.bounds.height + pad * 2);
    const ratio = Math.min((MINIMAP_W - 12) / spanW, (MINIMAP_H - 12) / spanH);
    const offsetX = (MINIMAP_W - spanW * ratio) / 2;
    const offsetY = (MINIMAP_H - spanH * ratio) / 2;
    const toMiniX = (wx: number) => offsetX + (wx - minX) * ratio;
    const toMiniY = (wy: number) => offsetY + (wy - minY) * ratio;

    // Viewport rectangle in world space
    const viewWorldX = -viewport.x / viewport.scale;
    const viewWorldY = -viewport.y / viewport.scale;
    const viewWorldW = stageSize.width / viewport.scale;
    const viewWorldH = stageSize.height / viewport.scale;

    return {
      minX,
      minY,
      ratio,
      offsetX,
      offsetY,
      toMiniX,
      toMiniY,
      viewRect: {
        x: toMiniX(viewWorldX),
        y: toMiniY(viewWorldY),
        w: Math.max(12, viewWorldW * ratio),
        h: Math.max(8, viewWorldH * ratio),
      },
    };
  }, [
    graph.bounds,
    graph.clusters.length,
    stageSize.height,
    stageSize.width,
    viewport.scale,
    viewport.x,
    viewport.y,
  ]);

  function handleMinimapClick(event: ReactPointerEvent<SVGSVGElement>) {
    if (!minimap) return;
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    const mx = event.clientX - rect.left;
    const my = event.clientY - rect.top;
    const worldX = minimap.minX + (mx - minimap.offsetX) / minimap.ratio;
    const worldY = minimap.minY + (my - minimap.offsetY) / minimap.ratio;
    setViewport((prev) => ({
      ...prev,
      x: Math.round(stageSize.width / 2 - worldX * prev.scale),
      y: Math.round(stageSize.height / 2 - worldY * prev.scale),
    }));
  }

  return (
    <div
      ref={stageRef}
      className={cn("canvas-stage", isPanning && "is-panning")}
      data-peer-board
      data-peer-canvas
      data-canvas-mode={canvasMode}
      data-canvas-clusters={graph.clusters.length}
      data-canvas-running-clusters={runningClusters}
      data-canvas-pending-clusters={pendingClusters}
      data-canvas-active-tone={activeRunTone}
      data-canvas-scale={zoomPercent}
      style={{
        backgroundSize: `${gridSpacing}px ${gridSpacing}px`,
        backgroundPosition: `${viewport.x}px ${viewport.y}px`,
      }}
      onPointerDown={startPan}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onDoubleClick={(event) => {
        const target = event.target as HTMLElement | null;
        if (!target?.closest("[data-canvas-interactive]")) {
          fitView();
        }
      }}
    >
      {/* Top-Left Floating Mode Switcher & Live Summary */}
      <div
        className="canvas-floating-top"
        data-canvas-interactive
        onPointerDown={(event) => event.stopPropagation()}
      >
        <div
          className="canvas-mode-pill"
          role="group"
          aria-label="画布展示模式"
        >
          <button
            type="button"
            className={cn(
              "canvas-mode-btn",
              canvasMode === "active" && "is-active",
            )}
            data-canvas-mode-btn="active"
            data-canvas-active-tone={activeRunTone}
            aria-pressed={canvasMode === "active"}
            onClick={() => switchMode("active")}
          >
            <Activity
              className={cn(
                "h-3 w-3",
                activeRunTone === "running"
                  ? "text-[var(--green)]"
                  : activeRunTone === "pending"
                    ? "text-[var(--amber)]"
                    : "",
              )}
            />
            <span>{activeRunLabel}</span>
            <span className="canvas-pill-count font-mono tabular">
              {graph.counts.activeClusters}
            </span>
          </button>
          <button
            type="button"
            className={cn(
              "canvas-mode-btn",
              canvasMode === "recent" && "is-active",
            )}
            data-canvas-mode-btn="recent"
            aria-pressed={canvasMode === "recent"}
            onClick={() => switchMode("recent")}
          >
            <History className="h-3 w-3" />
            <span>最近编排</span>
            <span className="canvas-pill-count font-mono tabular">
              {graph.counts.recentClusters}
            </span>
          </button>
        </div>

        <span className="canvas-telemetry-badge font-mono tabular">
          {runningClusters > 0 ? (
            <>
              <span className="running-pulse" />
              {graph.counts.runningNodes > 0
                ? `${graph.counts.runningNodes} 节点运行中`
                : `${runningClusters} 组运行中`}
              {pendingClusters > 0 ? ` · ${pendingClusters} 组待合入` : ""}
            </>
          ) : pendingClusters > 0 ? (
            <>{pendingClusters} 组待合入 · 0 节点运行中</>
          ) : (
            <>{graph.clusters.length} 组编排 · 拖拽平移 / ⌘滚轮缩放</>
          )}
        </span>
      </div>

      {/* Empty State when Active Mode has 0 live orchestrations */}
      {graph.clusters.length === 0 ? (
        <div
          className="canvas-empty-overlay"
          data-canvas-interactive
          onPointerDown={(event) => event.stopPropagation()}
        >
          <div className="canvas-empty-card">
            <span className="canvas-empty-icon">
              <Sparkles className="h-5 w-5 text-[var(--blue)]" />
            </span>
            <h3>
              {canvasMode === "active"
                ? "当前没有正在运行或待处理的 Agent 编排"
                : "当前筛选条件下没有匹配的编排任务"}
            </h3>
            <p>
              {canvasMode === "active"
                ? "发起任意 /peer 协同任务后会自动浮现在这张无限画布上，并实时展示主从流转与黑板收敛。"
                : "可放宽顶栏的搜索、Agent、Repo 或「含子Peer」筛选条件。"}
            </p>
            {canvasMode === "active" && graph.counts.recentClusters > 0 ? (
              <Button
                size="sm"
                variant="secondary"
                data-canvas-switch-recent
                onClick={() => switchMode("recent")}
              >
                <History className="h-3.5 w-3.5" />
                查看最近 {graph.counts.recentClusters} 组编排拓扑
              </Button>
            ) : null}
          </div>
        </div>
      ) : (
        /* GPU-composited Infinite World Layer */        <CanvasWorld
          viewport={viewport}
          visibleClusters={visibleClusters}
          visibleEdges={visibleEdges}
          visibleNodes={visibleNodes}
          nodeMap={nodeMap}
          selectedTopic={selectedTopic}
          latestEvents={latestEvents}
          startClusterDrag={startClusterDrag}
          startNodeDrag={startNodeDrag}
          handleNodeClick={handleNodeClick}
        />
      )}

      <CanvasChrome
        graph={graph}
        showMinimap={showMinimap}
        minimap={minimap}
        zoomPercent={zoomPercent}
        hasManualOffsets={hasManualOffsets}
        handleMinimapClick={handleMinimapClick}
        zoomBy={zoomBy}
        resetScale={() => setViewport((prev) => ({ ...prev, scale: 1 }))}
        fitView={fitView}
        toggleMinimap={() => setShowMinimap((v) => !v)}
        resetLayout={resetLayout}
      />
    </div>
  );
}

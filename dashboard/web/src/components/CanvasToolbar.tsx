// [INPUT]: 依赖 lucide-react 图标、../lib/canvas-layout 的 CanvasMode 类型、../lib/utils 的 cn 与 ../types 的 CanvasVisualMode
// [OUTPUT]: 导出 CanvasToolbar 顶部浮动工具栏（运行/最近编排模式切换、空间 DAG 与时序泳道双视图两段开关及实时遥测徽章）
// [POS]: dashboard/web/src/components 的画布顶部悬浮控制层，由 CanvasView 注入当前模式、计数与切换回调
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { Activity, Clock3, History, Waypoints } from "lucide-react";

import type { CanvasMode } from "../lib/canvas-layout";
import { cn } from "../lib/utils";
import type { CanvasVisualMode } from "../types";

export interface CanvasToolbarProps {
  canvasMode: CanvasMode;
  onSwitchMode: (mode: CanvasMode) => void;
  visualMode: CanvasVisualMode;
  onSwitchVisualMode: (mode: CanvasVisualMode) => void;
  activeRunLabel: string;
  activeRunTone: "running" | "pending" | "idle";
  activeClusters: number;
  recentClusters: number;
  runningClusters: number;
  pendingClusters: number;
  runningNodes: number;
  totalClusters: number;
}

export function CanvasToolbar({
  canvasMode,
  onSwitchMode,
  visualMode,
  onSwitchVisualMode,
  activeRunLabel,
  activeRunTone,
  activeClusters,
  recentClusters,
  runningClusters,
  pendingClusters,
  runningNodes,
  totalClusters,
}: CanvasToolbarProps) {
  return (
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
          onClick={() => onSwitchMode("active")}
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
            {activeClusters}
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
          onClick={() => onSwitchMode("recent")}
        >
          <History className="h-3 w-3" />
          <span>最近编排</span>
          <span className="canvas-pill-count font-mono tabular">
            {recentClusters}
          </span>
        </button>
      </div>

      <div
        className="canvas-mode-pill canvas-visual-pill"
        role="group"
        aria-label="画布视觉模式"
        data-canvas-visual-switch
      >
        <button
          type="button"
          className={cn(
            "canvas-mode-btn",
            visualMode === "dag" && "is-active",
          )}
          data-canvas-visual-btn="dag"
          aria-pressed={visualMode === "dag"}
          onClick={() => onSwitchVisualMode("dag")}
        >
          <Waypoints className="h-3 w-3" />
          <span>空间 DAG</span>
        </button>
        <button
          type="button"
          className={cn(
            "canvas-mode-btn",
            visualMode === "swimlane" && "is-active",
          )}
          data-canvas-visual-btn="swimlane"
          aria-pressed={visualMode === "swimlane"}
          onClick={() => onSwitchVisualMode("swimlane")}
        >
          <Clock3 className="h-3 w-3" />
          <span>时序泳道</span>
        </button>
      </div>

      <span className="canvas-telemetry-badge font-mono tabular">
        {runningClusters > 0 ? (
          <>
            <span className="running-pulse" />
            {runningNodes > 0
              ? `${runningNodes} 节点运行中`
              : `${runningClusters} 组运行中`}
            {pendingClusters > 0 ? ` · ${pendingClusters} 组待合入` : ""}
          </>
        ) : pendingClusters > 0 ? (
          <>{pendingClusters} 组待合入 · 0 节点运行中</>
        ) : (
          <>{totalClusters} 组编排 · 拖拽平移 / ⌘滚轮缩放</>
        )}
      </span>
    </div>
  );
}

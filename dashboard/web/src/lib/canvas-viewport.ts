// [INPUT]: 依赖 ./canvas-geometry 的 CanvasBounds、CanvasCluster 与 PointOffset 类型
// [OUTPUT]: 导出 ViewportTransform、DragSession、MIN_SCALE/MAX_SCALE/DRAG_THRESHOLD_PX、clampScale 与 computeMinimapProjection 缩略小地图投影纯函数
// [POS]: dashboard/web/src/lib 的画布视口交互模型模块，供 CanvasView 驱动拖拽会话、缩放与缩略图投影
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import type {
  CanvasBounds,
  CanvasCluster,
  PointOffset,
} from "./canvas-geometry";

export const MIN_SCALE = 0.08;
export const MAX_SCALE = 1.8;
export const DRAG_THRESHOLD_PX = 6;

export interface ViewportTransform {
  x: number;
  y: number;
  scale: number;
}

export type DragSession =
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

export function clampScale(next: number) {
  return Math.max(MIN_SCALE, Math.min(MAX_SCALE, Number(next.toFixed(3))));
}

export interface MinimapProjection {
  minX: number;
  minY: number;
  ratio: number;
  offsetX: number;
  offsetY: number;
  toMiniX: (worldX: number) => number;
  toMiniY: (worldY: number) => number;
  viewRect: { x: number; y: number; w: number; h: number };
}

export function computeMinimapProjection(
  bounds: CanvasBounds,
  clusters: readonly CanvasCluster[],
  viewport: ViewportTransform,
  stageSize: { width: number; height: number },
  minimapW: number,
  minimapH: number,
): MinimapProjection | null {
  if (clusters.length === 0) return null;
  const pad = 80;
  const minX = bounds.minX - pad;
  const minY = bounds.minY - pad;
  const spanW = Math.max(1, bounds.width + pad * 2);
  const spanH = Math.max(1, bounds.height + pad * 2);
  const ratio = Math.min((minimapW - 12) / spanW, (minimapH - 12) / spanH);
  const offsetX = (minimapW - spanW * ratio) / 2;
  const offsetY = (minimapH - spanH * ratio) / 2;
  const toMiniX = (worldX: number) => offsetX + (worldX - minX) * ratio;
  const toMiniY = (worldY: number) => offsetY + (worldY - minY) * ratio;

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
}

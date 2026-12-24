// [INPUT]: 依赖 @dnd-kit/core 的 pointerWithin、closestCenter 与 closestCorners 碰撞算子
// [OUTPUT]: 导出 boardCollisionDetection，严格隔离列级拖拽目标与卡片级拖拽目标以消除嵌套容器碰撞抖动
// [POS]: dashboard/web/src/lib 的看板拖拽碰撞检测策略，注入 BoardView 的 DndContext
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import {
  closestCenter,
  closestCorners,
  pointerWithin,
  type CollisionDetection,
} from "@dnd-kit/core";

const topicTargets = new Set(["topic", "column-drop"]);
const columnTargets = new Set(["column"]);

export const boardCollisionDetection: CollisionDetection = (args) => {
  const activeType = args.active.data.current?.type;
  const allowedTypes = activeType === "column" ? columnTargets : topicTargets;
  const containers = args.droppableContainers.filter((container) =>
    allowedTypes.has(String(container.data.current?.type || "")),
  );
  const filteredArgs = { ...args, droppableContainers: containers };

  if (activeType === "column") {
    return closestCenter(filteredArgs);
  }

  const pointerCollisions = pointerWithin(filteredArgs);
  if (pointerCollisions.length) {
    const topicCollisions = pointerCollisions.filter(
      (collision) =>
        collision.data?.droppableContainer?.data.current?.type === "topic",
    );
    if (topicCollisions.length) return topicCollisions;
    const dropCollisions = pointerCollisions.filter(
      (collision) =>
        collision.data?.droppableContainer?.data.current?.type ===
        "column-drop",
    );
    return dropCollisions.length ? dropCollisions : pointerCollisions;
  }
  return closestCorners(filteredArgs);
};

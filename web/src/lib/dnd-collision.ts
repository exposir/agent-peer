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

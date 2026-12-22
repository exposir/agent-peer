import type {
  CollisionDetection,
  DroppableContainer,
} from "@dnd-kit/core";
import { describe, expect, it } from "vitest";

import { boardCollisionDetection } from "./dnd-collision";

function container(id: string, type: string, rect: any): DroppableContainer {
  return {
    id,
    key: id,
    disabled: false,
    node: { current: null },
    rect: { current: rect },
    data: {
      current: {
        type,
        columnId: type === "column-drop" ? "pinned" : "running",
        topicName: type === "topic" ? "x" : undefined,
      },
    },
  } as DroppableContainer;
}

const rect = {
  top: 0,
  left: 0,
  right: 200,
  bottom: 100,
  width: 200,
  height: 100,
};

function args(type: string, containers: DroppableContainer[]) {
  return {
    active: {
      id: `${type}:active`,
      data: { current: { type } },
      rect: { current: { initial: rect, translated: rect } },
    },
    collisionRect: rect,
    droppableContainers: containers,
    droppableRects: new Map(containers.map((item) => [item.id, rect])),
    pointerCoordinates: { x: 100, y: 50 },
  } as Parameters<CollisionDetection>[0];
}

describe("board collision detection", () => {
  it("uses only columns while dragging a column", () => {
    const collisions = boardCollisionDetection(
      args("column", [
        container("column:attention", "column", rect),
        container("topic:running:x", "topic", rect),
        container("column-drop:pinned", "column-drop", rect),
      ]),
    );
    expect(collisions.map((item) => item.id)).toEqual(["column:attention"]);
  });

  it("prefers a topic hit over its parent column dropzone", () => {
    const collisions = boardCollisionDetection(
      args("topic", [
        container("topic:running:x", "topic", rect),
        container("column-drop:pinned", "column-drop", rect),
        container("column:running", "column", rect),
      ]),
    );
    expect(collisions.map((item) => item.id)).toEqual(["topic:running:x"]);
  });

  it("falls back to a column-drop hit when no topic is under the pointer", () => {
    const collisions = boardCollisionDetection(
      args("topic", [
        container("column-drop:pinned", "column-drop", rect),
        container("column:running", "column", rect),
      ]),
    );
    expect(collisions.map((item) => item.id)).toEqual(["column-drop:pinned"]);
  });
});

import { describe, expect, it } from "vitest";

import { planTopicDrop } from "./board-dnd";

describe("topic drag planning", () => {
  it("moves a pinned card downward and upward with exact full-list indices", () => {
    const base = {
      sourceColumn: "pinned" as const,
      targetColumn: "pinned" as const,
      topicStatus: "running" as const,
      pinnedTopicNames: ["a", "b", "c"],
      targetColumnNames: ["a", "b", "c"],
    };

    expect(
      planTopicDrop({
        ...base,
        topicName: "a",
        overTopicName: "c",
      }),
    ).toEqual({
      type: "reorder-pinned",
      pinnedTopicNames: ["b", "c", "a"],
    });
    expect(
      planTopicDrop({
        ...base,
        topicName: "c",
        overTopicName: "a",
      }),
    ).toEqual({
      type: "reorder-pinned",
      pinnedTopicNames: ["c", "a", "b"],
    });
  });

  it("pins into an empty Pinned column", () => {
    expect(
      planTopicDrop({
        sourceColumn: "running",
        targetColumn: "pinned",
        topicName: "x",
        topicStatus: "running",
        pinnedTopicNames: [],
        targetColumnNames: [],
      }),
    ).toEqual({
      type: "pin",
      pinnedTopicNames: ["x"],
    });
  });

  it("blocks cross-column moves between readonly status columns", () => {
    expect(
      planTopicDrop({
        sourceColumn: "running",
        targetColumn: "done",
        topicName: "x",
        topicStatus: "running",
        pinnedTopicNames: [],
        targetColumnNames: [],
      }),
    ).toMatchObject({
      type: "blocked",
      notice: expect.stringContaining("只读"),
    });
  });

  it("unpins to the factual column while retaining a stable manual order", () => {
    expect(
      planTopicDrop({
        sourceColumn: "pinned",
        targetColumn: "running",
        topicName: "x",
        topicStatus: "running",
        overTopicName: "r2",
        pinnedTopicNames: ["x", "y"],
        targetColumnNames: ["r1", "r2"],
      }),
    ).toEqual({
      type: "unpin",
      pinnedTopicNames: ["y"],
      manualOrder: {
        column: "running",
        names: ["r1", "x", "r2"],
      },
    });
  });
});

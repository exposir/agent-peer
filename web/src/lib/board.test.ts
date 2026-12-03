import { describe, expect, it } from "vitest";

import type { TopicSummary } from "../types";
import {
  DEFAULT_COLUMN_ORDER,
  buildBoardColumns,
  moveItem,
  naturalColumnForStatus,
  resolveTopicDrop,
} from "./board";
import { EMPTY_FILTERS } from "./filters";

function topic(
  name: string,
  status: TopicSummary["status"],
  updatedAt = "2026-12-03T10:00:00.000Z",
): TopicSummary {
  return {
    name,
    status,
    updatedAt,
    agent: "codex",
    session: null,
    cwd: `/work/${name}`,
    repoName: "repo",
    created: null,
    turns: 1,
    parent: null,
    branches: [],
    merged: null,
    hasPlan: false,
    quotaFallbackCount: 0,
    metaMissing: false,
    deadlock: status === "deadlock" ? { pid: 1, lockAgeSec: 90 } : null,
    running:
      status === "running" || status === "stalled"
        ? {
            pid: 2,
            alive: true,
            elapsedSec: 120,
            timeoutSec: null,
            uses: [],
            lastLogAgeSec: status === "stalled" ? 500 : 2,
            stalled: status === "stalled",
            latestLogFile: "001-codex.log",
            sid: null,
            token: null,
            children: [],
          }
        : null,
  };
}

describe("kanban board grouping", () => {
  it("maps read-only statuses to their factual columns", () => {
    expect(naturalColumnForStatus("deadlock")).toBe("attention");
    expect(naturalColumnForStatus("stalled")).toBe("attention");
    expect(naturalColumnForStatus("running")).toBe("running");
    expect(naturalColumnForStatus("unmerged")).toBe("unmerged");
    expect(naturalColumnForStatus("merged")).toBe("done");
    expect(naturalColumnForStatus("idle")).toBe("done");
    expect(naturalColumnForStatus("failed")).toBe("failed");
  });

  it("places pinned topics first and sorts attention by severity", () => {
    const topics = [
      topic("running-a", "running", "2026-12-03T11:00:00.000Z"),
      topic("stalled-b", "stalled", "2026-12-03T10:30:00.000Z"),
      topic("deadlock-c", "deadlock", "2026-12-03T09:00:00.000Z"),
      topic("pinned-z", "unmerged", "2026-12-01T10:00:00.000Z"),
      topic("failed-d", "failed", "2026-12-03T08:00:00.000Z"),
    ];
    const columns = buildBoardColumns(topics, EMPTY_FILTERS, {
      columnOrder: ["failed", ...DEFAULT_COLUMN_ORDER.filter((id) => id !== "failed")],
      pinnedTopicNames: ["pinned-z"],
      manualOrders: {},
    });

    expect(columns.map((column) => column.id)).toEqual([
      "failed",
      "pinned",
      "attention",
      "running",
      "unmerged",
      "done",
    ]);
    expect(columns[0].topics.map((item) => item.name)).toEqual(["failed-d"]);
    expect(columns[1].topics.map((item) => item.name)).toEqual(["pinned-z"]);
    expect(columns[2].topics.map((item) => item.name)).toEqual([
      "deadlock-c",
      "stalled-b",
    ]);
    expect(columns[3].topics.map((item) => item.name)).toEqual(["running-a"]);
    expect(columns[4].topics).toEqual([]);
  });

  it("applies persisted manual order only within its factual column", () => {
    const topics = [
      topic("a", "running", "2026-12-03T11:00:00.000Z"),
      topic("b", "running", "2026-12-03T10:00:00.000Z"),
      topic("c", "running", "2026-12-03T09:00:00.000Z"),
    ];
    const columns = buildBoardColumns(topics, EMPTY_FILTERS, {
      columnOrder: DEFAULT_COLUMN_ORDER,
      pinnedTopicNames: [],
      manualOrders: { running: ["c", "a"] },
    });
    expect(columns.find((column) => column.id === "running")?.topics.map((item) => item.name)).toEqual([
      "c",
      "a",
      "b",
    ]);
  });
});

describe("dnd semantics", () => {
  it("allows pinning, unpinning, same-column reorder and blocks factual cross-column moves", () => {
    expect(
      resolveTopicDrop({
        topicStatus: "running",
        sourceColumn: "running",
        targetColumn: "pinned",
      }),
    ).toEqual({ type: "pin" });
    expect(
      resolveTopicDrop({
        topicStatus: "running",
        sourceColumn: "pinned",
        targetColumn: "running",
      }),
    ).toEqual({ type: "unpin", notice: undefined });
    expect(
      resolveTopicDrop({
        topicStatus: "running",
        sourceColumn: "pinned",
        targetColumn: "done",
      }),
    ).toMatchObject({ type: "unpin", notice: expect.stringContaining("已取消置顶") });
    expect(
      resolveTopicDrop({
        topicStatus: "running",
        sourceColumn: "running",
        targetColumn: "done",
      }),
    ).toMatchObject({ type: "blocked", notice: expect.stringContaining("只读") });
    expect(
      resolveTopicDrop({
        topicStatus: "stalled",
        sourceColumn: "attention",
        targetColumn: "attention",
      }),
    ).toEqual({ type: "reorder" });
  });

  it("moves an item without mutating the original order", () => {
    const source = ["a", "b", "c"];
    expect(moveItem(source, 0, 2)).toEqual(["b", "c", "a"]);
    expect(source).toEqual(["a", "b", "c"]);
  });
});

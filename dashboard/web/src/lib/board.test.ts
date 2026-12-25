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
    expect(naturalColumnForStatus("failed", "needs_you")).toBe("attention");
    expect(naturalColumnForStatus("idle", "needs_you")).toBe("attention");
    expect(naturalColumnForStatus("unmerged", "needs_you")).toBe("attention");
    expect(naturalColumnForStatus("merged", "needs_you")).toBe("done");
    expect(naturalColumnForStatus("running", "needs_you")).toBe("running");
  });

  it("surfaces peerState needs_you in Attention column and attentionOnly filter", () => {
    const waiting = {
      ...topic("needs-topic", "failed"),
      peerState: "needs_you" as const,
    };
    const root = {
      ...topic("needs-root", "idle"),
      branches: ["needs-root.b1"],
    };
    const child = {
      ...topic("needs-root.b1", "failed"),
      parent: "needs-root",
      peerState: "needs_you" as const,
    };
    const allColumns = buildBoardColumns([waiting], EMPTY_FILTERS, {
      columnOrder: DEFAULT_COLUMN_ORDER,
      pinnedTopicNames: [],
      manualOrders: {},
      boardScope: "all",
    });
    expect(
      allColumns.find((c) => c.id === "attention")?.topics.map((t) => t.name),
    ).toContain("needs-topic");
    expect(
      allColumns.find((c) => c.id === "failed")?.topics,
    ).toEqual([]);

    const rootColumns = buildBoardColumns([root, child], EMPTY_FILTERS, {
      columnOrder: DEFAULT_COLUMN_ORDER,
      pinnedTopicNames: [],
      manualOrders: {},
      boardScope: "roots",
    });
    expect(
      rootColumns.find((c) => c.id === "attention")?.topics.map((t) => t.name),
    ).toEqual(["needs-root"]);

    const filtered = buildBoardColumns(
      [waiting, topic("plain-failed", "failed")],
      { ...EMPTY_FILTERS, attentionOnly: true },
      {
        columnOrder: DEFAULT_COLUMN_ORDER,
        pinnedTopicNames: [],
        manualOrders: {},
        boardScope: "all",
      },
    );
    expect(
      filtered.find((c) => c.id === "attention")?.topics.map((t) => t.name),
    ).toEqual(["needs-topic"]);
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

  it("rolls up active child branches onto their root anchor in roots scope and supports flat all scope", () => {
    const anchor: TopicSummary = {
      ...topic("discuss-root", "idle", "2026-12-24T11:37:00.000Z"),
      turns: 0,
      branches: ["discuss-root.b1", "discuss-root.b2"],
      usage: null,
    };
    const child1: TopicSummary = {
      ...topic("discuss-root.b1", "running", "2026-12-24T11:41:00.000Z"),
      parent: "discuss-root",
      displayTitle: "盘点 Homebrew 升级项",
      usage: {
        turns: 1,
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 1500,
        costUsd: 0.25,
        durationMs: 12000,
      },
    };
    const child2: TopicSummary = {
      ...topic("discuss-root.b2", "running", "2026-12-24T11:42:00.000Z"),
      parent: "discuss-root",
      displayTitle: "盘点 AI CLI 工具",
      usage: {
        turns: 1,
        inputTokens: 2000,
        outputTokens: 500,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 2500,
        costUsd: 0.4,
        durationMs: 15000,
      },
    };

    const grouped = buildBoardColumns([anchor, child1, child2], EMPTY_FILTERS, {
      columnOrder: DEFAULT_COLUMN_ORDER,
      pinnedTopicNames: [],
      manualOrders: {},
      boardScope: "roots",
    });
    const runningCol = grouped.find((c) => c.id === "running")!;
    const doneCol = grouped.find((c) => c.id === "done")!;
    expect(runningCol.topics.map((t) => t.name)).toEqual(["discuss-root"]);
    expect(doneCol.topics).toEqual([]);
    const rollup = runningCol.rollups?.get("discuss-root");
    expect(rollup?.effectiveStatus).toBe("running");
    expect(rollup?.counts.running).toBe(2);
    expect(rollup?.usage?.totalTokens).toBe(4000);
    expect(rollup?.usage?.costUsd).toBe(0.65);
    expect(rollup?.latestUpdatedAt).toBe("2026-12-24T11:42:00.000Z");

    // Searching a child title keeps its parent root visible and records matched descendant
    const searched = buildBoardColumns(
      [anchor, child1, child2],
      { ...EMPTY_FILTERS, query: "Homebrew" },
      {
        columnOrder: DEFAULT_COLUMN_ORDER,
        pinnedTopicNames: [],
        manualOrders: {},
        boardScope: "roots",
      },
    );
    const searchedRunning = searched.find((c) => c.id === "running")!;
    expect(searchedRunning.topics.map((t) => t.name)).toEqual(["discuss-root"]);
    expect(
      searchedRunning.matchedDescendants?.get("discuss-root")?.has("discuss-root.b1"),
    ).toBe(true);

    // Switching to flat "all" scope shows children in Running and anchor in Done
    const flat = buildBoardColumns([anchor, child1, child2], EMPTY_FILTERS, {
      columnOrder: DEFAULT_COLUMN_ORDER,
      pinnedTopicNames: [],
      manualOrders: {},
      boardScope: "all",
    });
    expect(flat.find((c) => c.id === "running")?.topics.map((t) => t.name)).toEqual([
      "discuss-root.b2",
      "discuss-root.b1",
    ]);
    expect(flat.find((c) => c.id === "done")?.topics.map((t) => t.name)).toEqual([
      "discuss-root",
    ]);

    // Switching to "orchestrated" hides solo roots with 0 child peers and keeps multi-peer roots
    const solo = topic("solo-root", "running", "2026-12-24T11:43:00.000Z");
    const orchestrated = buildBoardColumns(
      [solo, anchor, child1, child2],
      EMPTY_FILTERS,
      {
        columnOrder: DEFAULT_COLUMN_ORDER,
        pinnedTopicNames: [],
        manualOrders: {},
        boardScope: "orchestrated",
      },
    );
    expect(
      orchestrated.find((c) => c.id === "running")?.topics.map((t) => t.name),
    ).toEqual(["discuss-root"]);
    expect(
      orchestrated.flatMap((c) => c.topics.map((t) => t.name)),
    ).toEqual(["discuss-root"]);
  });

  it("distinguishes deadlocked child rollup, all-failed anchor, and partial-failed completed root", () => {
    const stuckRoot: TopicSummary = {
      ...topic("stuck-root", "idle"),
      turns: 0,
      branches: ["stuck-root.b1"],
    };
    const stuckChild: TopicSummary = {
      ...topic("stuck-root.b1", "deadlock"),
      parent: "stuck-root",
    };

    const deadAnchor: TopicSummary = {
      ...topic("dead-anchor", "idle"),
      turns: 0,
      branches: ["dead-anchor.b1"],
    };
    const deadChild: TopicSummary = {
      ...topic("dead-anchor.b1", "failed"),
      parent: "dead-anchor",
    };

    const partialRoot: TopicSummary = {
      ...topic("partial-root", "idle"),
      turns: 3,
      branches: ["partial-root.b1", "partial-root.b2"],
    };
    const partialFail: TopicSummary = {
      ...topic("partial-root.b1", "failed"),
      parent: "partial-root",
    };
    const partialOk: TopicSummary = {
      ...topic("partial-root.b2", "idle"),
      parent: "partial-root",
    };

    const cols = buildBoardColumns(
      [stuckRoot, stuckChild, deadAnchor, deadChild, partialRoot, partialFail, partialOk],
      EMPTY_FILTERS,
      {
        columnOrder: DEFAULT_COLUMN_ORDER,
        pinnedTopicNames: [],
        manualOrders: {},
        boardScope: "roots",
      },
    );

    expect(cols.find((c) => c.id === "attention")?.topics.map((t) => t.name)).toEqual([
      "stuck-root",
    ]);
    expect(cols.find((c) => c.id === "failed")?.topics.map((t) => t.name)).toEqual([
      "dead-anchor",
    ]);
    expect(cols.find((c) => c.id === "done")?.topics.map((t) => t.name)).toEqual([
      "partial-root",
    ]);
    expect(
      cols.find((c) => c.id === "done")?.rollups?.get("partial-root")?.counts.failed,
    ).toBe(1);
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

import { describe, expect, it } from "vitest";

import { EMPTY_FILTERS } from "./filters";
import {
  buildReplyThreads,
  buildTaskTree,
  computeSpanGeometry,
  formatCostUsd,
  formatTokens,
  groupOrchestrationRuns,
  isStragglerNode,
  orchestrationModeLabel,
  resolveRootTopic,
  type TaskTreeNode,
} from "./orchestration";
import { makeTopic } from "../test/fixtures";
import type { BoardEntry, BoardTask, UsageStats } from "../types";

function usage(overrides: Partial<UsageStats> = {}): UsageStats {
  return {
    turns: 1,
    inputTokens: 400,
    outputTokens: 600,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 1000,
    costUsd: 0.5,
    durationMs: 1000,
    ...overrides,
  };
}

function flattenTree(nodes: TaskTreeNode[]) {
  const out: TaskTreeNode[] = [];
  const walk = (items: TaskTreeNode[]) => {
    for (const item of items) {
      out.push(item);
      walk(item.children);
    }
  };
  walk(nodes);
  return out;
}

describe("orchestration run grouping", () => {
  const rootA = makeTopic("root-a", "running", {
    updatedAt: "2026-12-22T10:00:00.000Z",
    branches: ["branch-a1", "branch-a2"],
    hasBoard: true,
    boardSummary: {
      posts: 3,
      tasksTotal: 2,
      tasksDone: 1,
      converged: false,
    },
    usage: usage({ totalTokens: 1000, costUsd: 0.5 }),
  });
  const branchA1 = makeTopic("branch-a1", "running", {
    parent: "root-a",
    updatedAt: "2026-12-22T10:05:00.000Z",
    agent: "claude",
    usage: usage({ totalTokens: 2000, costUsd: 1.5 }),
    boardSummary: {
      posts: 3,
      tasksTotal: 2,
      tasksDone: 1,
      converged: false,
    },
  });
  const branchA2 = makeTopic("branch-a2", "merged", {
    parent: "root-a",
    updatedAt: "2026-12-22T10:04:00.000Z",
  });
  const rootB = makeTopic("root-b", "idle", {
    updatedAt: "2026-12-22T11:00:00.000Z",
    branches: ["branch-b1"],
    hasPlan: true,
  });
  const branchB1 = makeTopic("branch-b1", "idle", {
    parent: "root-b",
    updatedAt: "2026-12-22T11:02:00.000Z",
  });
  const soloC = makeTopic("solo-c", "idle", {
    updatedAt: "2026-12-22T12:00:00.000Z",
  });
  const rootDead = makeTopic("root-dead", "deadlock", {
    updatedAt: "2026-12-22T09:00:00.000Z",
    branches: ["dead-branch"],
  });
  const deadBranch = makeTopic("dead-branch", "idle", {
    parent: "root-dead",
    updatedAt: "2026-12-22T09:01:00.000Z",
  });
  const forkRoot = makeTopic("fork-root", "idle", {
    updatedAt: "2026-12-22T08:00:00.000Z",
    branches: ["fork-branch"],
  });
  const forkBranch = makeTopic("fork-branch", "unmerged", {
    parent: "fork-root",
    worktreeBranch: "peer/fork.b1",
    updatedAt: "2026-12-22T08:01:00.000Z",
  });
  const asyncRoot = makeTopic("async-root", "running", {
    updatedAt: "2026-12-22T07:00:00.000Z",
    branches: ["b1", "b2", "b3", "b4"],
    hasBoard: true,
    boardSummary: {
      posts: 4,
      tasksTotal: 4,
      tasksDone: 2,
      converged: false,
    },
  });
  const asyncBranches = ["b1", "b2", "b3", "b4"].map((name) =>
    makeTopic(name, "idle", {
      parent: "async-root",
      updatedAt: "2026-12-22T07:01:00.000Z",
    }),
  );

  const topics = [
    rootA,
    branchA1,
    branchA2,
    rootB,
    branchB1,
    soloC,
    rootDead,
    deadBranch,
    forkRoot,
    forkBranch,
    asyncRoot,
    ...asyncBranches,
  ];

  it("groups flat topics by root and pins active runs ahead of newer idle ones", () => {
    const runs = groupOrchestrationRuns(topics, EMPTY_FILTERS, false);
    expect(runs.map((run) => run.rootName)).toEqual([
      "root-a",
      "root-dead",
      "async-root",
      "solo-c",
      "root-b",
      "fork-root",
    ]);
    const runA = runs.find((run) => run.rootName === "root-a")!;
    expect(runA.nodeCount).toBe(3);
    expect(runA.branchCount).toBe(2);
    expect(runA.runningCount).toBe(2);
    expect(runA.attention).toBe(false);
    expect(runA.active).toBe(true);
    expect(runA.posts).toBe(3);
    expect(runA.tasksTotal).toBe(2);
    expect(runA.tasksDone).toBe(1);
    expect(runA.hasBoard).toBe(true);
    expect(runA.tokens).toBe(3000);
    expect(runA.costUsd).toBeCloseTo(2);
    expect(runA.mode).toBe("discuss_async");
    expect(runA.isMulti).toBe(true);
  });

  it("filters solo runs when onlyMulti is enabled", () => {
    const runs = groupOrchestrationRuns(topics, EMPTY_FILTERS, true);
    expect(runs.map((run) => run.rootName)).toContain("root-a");
    expect(runs.map((run) => run.rootName)).toContain("root-b");
    expect(runs.map((run) => run.rootName)).toContain("fork-root");
    expect(runs.map((run) => run.rootName)).not.toContain("solo-c");
  });

  it("keeps a run visible when any branch matches the dashboard filters", () => {
    const runs = groupOrchestrationRuns(
      topics,
      { ...EMPTY_FILTERS, agent: "claude" },
      false,
    );
    expect(runs.map((run) => run.rootName)).toEqual(["root-a"]);
    expect(runs[0].nodeCount).toBe(3);

    const byQuery = groupOrchestrationRuns(
      topics,
      { ...EMPTY_FILTERS, query: "branch-b1" },
      false,
    );
    expect(byQuery.map((run) => run.rootName)).toEqual(["root-b"]);
    expect(byQuery[0].mode).toBe("plan");

    const attention = groupOrchestrationRuns(
      topics,
      { ...EMPTY_FILTERS, attentionOnly: true },
      false,
    );
    expect(attention.map((run) => run.rootName)).toEqual(["root-dead"]);
  });

  it("infers mode badges across async, discuss, plan, fork, spawn and solo runs", () => {
    const runs = groupOrchestrationRuns(topics, EMPTY_FILTERS, false);
    const modes = Object.fromEntries(
      runs.map((run) => [run.rootName, run.mode]),
    );
    expect(modes).toMatchObject({
      "root-a": "discuss_async",
      "root-b": "plan",
      "solo-c": "solo",
      "root-dead": "spawn",
      "fork-root": "fork",
      "async-root": "discuss_async",
    });
    expect(orchestrationModeLabel("discuss_async")).toBe("async");
    expect(orchestrationModeLabel("discuss")).toBe("discuss");
    expect(orchestrationModeLabel(null)).toBe("solo");
  });

  it("resolves a branch back to its root without looping on bad metadata", () => {
    expect(resolveRootTopic(topics, "branch-a1")).toBe("root-a");
    expect(resolveRootTopic(topics, "root-a")).toBe("root-a");
    expect(resolveRootTopic(topics, "missing")).toBeNull();
    expect(resolveRootTopic(topics, null)).toBeNull();

    const cyclic = [
      makeTopic("x", "idle", { parent: "y" }),
      makeTopic("y", "idle", { parent: "x" }),
    ];
    expect(groupOrchestrationRuns(cyclic, EMPTY_FILTERS, false)).toHaveLength(1);
  });

  it("does not double-count shared board summaries across branches", () => {
    const runs = groupOrchestrationRuns(
      [rootA, branchA1, branchA2],
      EMPTY_FILTERS,
      false,
    );
    expect(runs[0].posts).toBe(3);
    expect(runs[0].tasksTotal).toBe(2);
  });
});

describe("orchestration helpers", () => {
  it("flags stragglers only past both the 1.8x median and 5s floor", () => {
    expect(isStragglerNode({ durationMs: 60_000 }, 10_000)).toBe(true);
    expect(isStragglerNode({ durationMs: 5_000 }, 1_000)).toBe(false);
    expect(isStragglerNode({ durationMs: 18_000 }, 10_000)).toBe(false);
    expect(isStragglerNode({ durationMs: 19_000 }, 10_000)).toBe(true);
    expect(isStragglerNode({ durationMs: 60_000 }, 0)).toBe(false);
    expect(isStragglerNode({ durationMs: Number.NaN }, 10_000)).toBe(false);
  });

  it("builds a task tree with orphan roots and cycle safety", () => {
    const tasks: BoardTask[] = [
      { id: 1, title: "root", body: "", status: "open", result: "" },
      {
        id: 2,
        parentId: 1,
        title: "child",
        body: "",
        status: "claimed",
        result: "",
      },
      {
        id: 3,
        parentId: 2,
        title: "grandchild",
        body: "",
        status: "proved",
        result: "done",
      },
      {
        id: 4,
        parentId: 99,
        title: "orphan",
        body: "",
        status: "open",
        result: "",
      },
      {
        id: 5,
        parentId: 4,
        title: "orphan child",
        body: "",
        status: "open",
        result: "",
      },
      {
        id: 6,
        parentId: 7,
        title: "cycle a",
        body: "",
        status: "open",
        result: "",
      },
      {
        id: 7,
        parentId: 6,
        title: "cycle b",
        body: "",
        status: "open",
        result: "",
      },
      { id: 2, title: "duplicate", body: "", status: "open", result: "" },
      { id: 0, title: "invalid", body: "", status: "open", result: "" },
    ];
    const tree = buildTaskTree(tasks);
    expect(tree.map((node) => node.task.id)).toEqual([1, 4, 6]);
    const flat = flattenTree(tree);
    expect(flat.map((node) => node.task.id)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(flat.find((node) => node.task.id === 3)?.depth).toBe(2);
    expect(flat.find((node) => node.task.id === 5)?.depth).toBe(1);
    expect(flat.find((node) => node.task.title === "duplicate")).toBeUndefined();
    expect(flat.find((node) => node.task.id === 0)).toBeUndefined();
  });

  it("threads board posts by replyTo with depth, orphans and cycles", () => {
    const post = (
      seq: number,
      replyTo?: number | null,
      kind = "note",
    ): BoardEntry => ({
      seq,
      time: "",
      from: "codex",
      topic: "root-a",
      kind,
      replyTo,
      text: `post ${seq}`,
    });
    const threads = buildReplyThreads([
      post(1),
      post(2, 1),
      post(3, 2),
      post(4, 99),
      post(5, 5),
      post(6, 7),
      post(7, 6),
      post(10, 12),
      post(12),
    ]);
    expect(threads.map((thread) => thread.root.seq)).toEqual([
      1, 4, 5, 6, 12,
    ]);
    const first = threads[0];
    expect(first.count).toBe(3);
    expect(first.replies).toEqual([
      { entry: expect.objectContaining({ seq: 2 }), depth: 1 },
      { entry: expect.objectContaining({ seq: 3 }), depth: 2 },
    ]);
    expect(threads[1].replies).toEqual([]);
    expect(threads[2].root.seq).toBe(5);
    expect(threads[3].replies).toEqual([
      { entry: expect.objectContaining({ seq: 7 }), depth: 1 },
    ]);
    expect(threads[4].replies).toEqual([
      { entry: expect.objectContaining({ seq: 10 }), depth: 1 },
    ]);
  });

  it("computes span geometry with clamping and a 2% minimum width", () => {
    expect(
      computeSpanGeometry({ startMs: 2000, endMs: 5000 }, 1000, 10000),
    ).toEqual({ leftPct: 10, widthPct: 30 });
    const narrow = computeSpanGeometry(
      { startMs: 2100, endMs: 2200 },
      1000,
      100000,
    );
    expect(narrow.leftPct).toBeCloseTo(1.1, 5);
    expect(narrow.widthPct).toBe(2);
    expect(
      computeSpanGeometry({ startMs: -500, endMs: 1000 }, 1000, 10000),
    ).toEqual({ leftPct: 0, widthPct: 15 });
    expect(
      computeSpanGeometry({ startMs: 50000, endMs: 60000 }, 1000, 10000),
    ).toEqual({ leftPct: 98, widthPct: 2 });
    expect(
      computeSpanGeometry({ startMs: 1000, endMs: 2000 }, 1000, 0),
    ).toEqual({ leftPct: 0, widthPct: 100 });
  });

  it("formats token counts and costs compactly", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(Number.NaN)).toBe("0");
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(12000)).toBe("12k");
    expect(formatTokens(571500)).toBe("571.5k");
    expect(formatTokens(1234567)).toBe("1.2M");
    expect(formatTokens(1500000000)).toBe("1.5B");

    expect(formatCostUsd(0)).toBe("$0.00");
    expect(formatCostUsd(28.58)).toBe("$28.58");
    expect(formatCostUsd(0.0042)).toBe("$0.0042");
    expect(formatCostUsd(-1)).toBe("$0.00");
    expect(formatCostUsd(undefined)).toBe("$0.00");
  });
});

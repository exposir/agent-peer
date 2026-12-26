import { describe, expect, it } from "vitest";

import { makeTopic } from "../test/fixtures";
import { buildCanvasGraph } from "./canvas-layout";
import {
  computeClusterVisibility,
  isAttentionBranch,
  isTerminalTaskStatus,
} from "./canvas-visibility";
import { buildTopicHierarchy } from "./hierarchy";
import { EMPTY_FILTERS } from "./filters";

function assertNoOrphanEdges(graph: ReturnType<typeof buildCanvasGraph>) {
  const known = new Set<string>();
  for (const node of graph.nodes) known.add(node.id);
  for (const header of graph.stageHeaders) known.add(header.id);
  for (const edge of graph.edges) {
    expect(known.has(edge.fromId), `edge ${edge.id} fromId`).toBe(true);
    expect(known.has(edge.toId), `edge ${edge.id} toId`).toBe(true);
  }
}

describe("canvas visibility hidden-completed pruning", () => {
  it("classifies attention branches and terminal board tasks", () => {
    for (const status of [
      "running",
      "stalled",
      "deadlock",
      "failed",
      "unmerged",
    ] as const) {
      expect(isAttentionBranch(makeTopic("s", status))).toBe(true);
    }
    expect(
      isAttentionBranch(
        makeTopic("needs", "idle", { peerState: "needs_you", merged: null }),
      ),
    ).toBe(true);
    expect(
      isAttentionBranch(
        makeTopic("needs-done", "idle", {
          peerState: "needs_you",
          merged: "2026-12-24T10:00:00Z",
        }),
      ),
    ).toBe(false);
    for (const worktreeState of ["pending", "branch-only", "unknown"] as const) {
      expect(
        isAttentionBranch(makeTopic("wt", "idle", { worktreeState })),
      ).toBe(true);
    }
    expect(
      isAttentionBranch(
        makeTopic("wt-old", "idle", { worktreeState: "orphaned" }),
      ),
    ).toBe(false);

    for (const status of ["proved", "done", "refuted", "failed", "DONE"]) {
      expect(isTerminalTaskStatus(status)).toBe(true);
    }
    for (const status of ["open", "claimed", "split", ""]) {
      expect(isTerminalTaskStatus(status)).toBe(false);
    }
  });

  it("prunes completed branches and terminal tasks in mixed clusters while preserving closure, selected topic and full board stats", () => {
    const root = makeTopic("vis-root", "running", {
      branches: ["vis-root.b1", "vis-root.b2", "vis-root.b3", "vis-root.b4", "vis-root.b5"],
      hasBoard: true,
      boardSummary: {
        posts: 9,
        tasksTotal: 5,
        tasksDone: 2,
        converged: false,
        convergeState: "pending",
        tasks: [
          { id: 1, title: "done", status: "done", owner: "vis-root.b1" },
          { id: 2, title: "claimed", status: "claimed", owner: "vis-root.b3" },
          { id: 3, title: "proved", status: "proved", owner: "vis-root.b3" },
          { id: 4, title: "open", status: "open", owner: "vis-root" },
          { id: 5, title: "failed", status: "failed", owner: "vis-root.b1" },
        ],
        peerLinks: [
          { fromTopic: "vis-root.b1", toTopic: "vis-root.b2.c1", kind: "finding", count: 1 },
          { fromTopic: "vis-root.b5", toTopic: "vis-root.b1", kind: "review", count: 1 },
        ],
      },
    });
    const b1 = makeTopic("vis-root.b1", "running", {
      parent: "vis-root",
      created: "2026-12-24T10:00:00Z",
    });
    const b2 = makeTopic("vis-root.b2", "idle", {
      parent: "vis-root",
      created: "2026-12-24T10:00:00Z",
      branches: ["vis-root.b2.c1"],
    });
    const c1 = makeTopic("vis-root.b2.c1", "running", {
      parent: "vis-root.b2",
      inheritFrom: "vis-root.b1",
      created: "2026-12-24T10:00:00Z",
    });
    const b3 = makeTopic("vis-root.b3", "idle", {
      parent: "vis-root",
      created: "2026-12-24T10:00:00Z",
    });
    const b4 = makeTopic("vis-root.b4", "merged", {
      parent: "vis-root",
      merged: "2026-12-24T10:10:00Z",
      created: "2026-12-24T10:00:00Z",
    });
    const b5 = makeTopic("vis-root.b5", "merged", {
      parent: "vis-root",
      merged: "2026-12-24T10:10:00Z",
      created: "2026-12-24T10:00:00Z",
    });
    const topics = [root, b1, b2, c1, b3, b4, b5];

    const hierarchy = buildTopicHierarchy(topics);
    const rollup = hierarchy.rollups.get("vis-root")!;
    const visible = computeClusterVisibility({
      root,
      descendants: rollup.descendants,
      tasks: root.boardSummary!.tasks,
      parentOf: hierarchy.parentOf,
      hideCompleted: true,
      keepTopicNames: ["vis-root.b4"],
    });
    expect(visible.isMixed).toBe(true);
    expect(visible.hideableBranchCount).toBe(4);
    expect(visible.hiddenBranchCount).toBe(1);
    expect(visible.descendants.map((topic) => topic.name)).not.toContain("vis-root.b5");
    expect(visible.descendants.map((topic) => topic.name)).toEqual(
      expect.arrayContaining([
        "vis-root.b1",
        "vis-root.b2",
        "vis-root.b2.c1",
        "vis-root.b3",
        "vis-root.b4",
      ]),
    );
    expect(visible.tasks.map((task) => task.id)).toEqual([2, 4]);

    const graph = buildCanvasGraph(topics, EMPTY_FILTERS, {
      mode: "active",
      hideCompleted: true,
      keepTopicNames: ["vis-root.b4"],
    });
    expect(graph.counts.hiddenBranches).toBe(1);
    expect(graph.counts.hideableBranches).toBe(4);
    expect(graph.clusters[0].hiddenBranchCount).toBe(1);
    const ids = new Set(graph.nodes.map((node) => node.id));
    expect(ids.has("vis-root.b5")).toBe(false);
    expect(ids.has("vis-root.b1")).toBe(true);
    expect(ids.has("vis-root.b2")).toBe(true); // parentOf closure of active c1
    expect(ids.has("vis-root.b2.c1")).toBe(true);
    expect(ids.has("vis-root.b3")).toBe(true); // owner of non-terminal task #2
    expect(ids.has("vis-root.b4")).toBe(true); // selected topic keepTopicNames
    expect(ids.has("task:vis-root:1")).toBe(false);
    expect(ids.has("task:vis-root:3")).toBe(false);
    expect(ids.has("task:vis-root:5")).toBe(false);
    expect(ids.has("task:vis-root:2")).toBe(true);
    expect(ids.has("task:vis-root:4")).toBe(true);

    const boardNode = graph.nodes.find((node) => node.kind === "board")!;
    expect(boardNode.topic?.boardSummary).toMatchObject({
      tasksTotal: 5,
      tasksDone: 2,
      converged: false,
      convergeState: "pending",
    });
    const arcs = graph.edges.filter((edge) => edge.kind === "peer-arc");
    expect(arcs).toHaveLength(1);
    expect(arcs[0]).toMatchObject({
      fromId: "vis-root.b1",
      toId: "vis-root.b2.c1",
    });
    assertNoOrphanEdges(graph);
  });

  it("recompresses stages and sandbox zones after hiding completed branches", () => {
    const root = makeTopic("stage-hide-root", "running", {
      branches: [
        "stage-hide-root.b1",
        "stage-hide-root.b2",
        "stage-hide-root.b3",
        "stage-hide-root.b4",
      ],
      sandboxMode: "shared",
    });
    const b1 = makeTopic("stage-hide-root.b1", "running", {
      parent: "stage-hide-root",
      created: "2026-12-24T10:00:00Z",
      sandboxMode: "worktree",
    });
    const b2 = makeTopic("stage-hide-root.b2", "running", {
      parent: "stage-hide-root",
      created: "2026-12-24T10:00:00Z",
      sandboxMode: "worktree",
    });
    const b3 = makeTopic("stage-hide-root.b3", "merged", {
      parent: "stage-hide-root",
      created: "2026-12-24T10:00:00Z",
      sandboxMode: "worktree",
    });
    const b4 = makeTopic("stage-hide-root.b4", "merged", {
      parent: "stage-hide-root",
      created: "2026-12-24T10:10:00Z",
      inheritFrom: "stage-hide-root.b3",
      sandboxMode: "worktree",
    });
    const topics = [root, b1, b2, b3, b4];

    const expanded = buildCanvasGraph(topics, EMPTY_FILTERS, {
      mode: "active",
      hideCompleted: false,
    });
    expect(expanded.stageHeaders.map((header) => header.label)).toEqual([
      "阶段 1",
      "阶段 2",
    ]);
    expect(expanded.sandboxZones).toHaveLength(1);
    expect(expanded.clusters[0].hiddenBranchCount).toBe(0);
    expect(expanded.counts.hiddenBranches).toBe(0);
    expect(expanded.counts.hideableBranches).toBe(2);

    const hidden = buildCanvasGraph(topics, EMPTY_FILTERS, {
      mode: "active",
      hideCompleted: true,
    });
    expect(hidden.stageHeaders).toHaveLength(0);
    expect(
      hidden.nodes.some(
        (node) => node.id === "stage-hide-root.b3" || node.id === "stage-hide-root.b4",
      ),
    ).toBe(false);
    expect(hidden.clusters[0].hiddenBranchCount).toBe(2);
    expect(hidden.counts.hiddenBranches).toBe(2);
    expect(hidden.sandboxZones).toHaveLength(1);
    expect(hidden.sandboxZones[0].height).toBeLessThan(
      expanded.sandboxZones[0].height,
    );
    expect(hidden.clusters[0].width).toBeLessThan(expanded.clusters[0].width);
    assertNoOrphanEdges(hidden);
  });

  it("keeps pure history review clusters intact and excludes them from hideable counts", () => {
    const root = makeTopic("history-root", "merged", {
      branches: ["history-root.b1", "history-root.b2"],
      hasBoard: true,
      boardSummary: {
        posts: 5,
        tasksTotal: 2,
        tasksDone: 2,
        converged: true,
        convergeState: "converged",
        tasks: [
          { id: 1, title: "done", status: "done", owner: "history-root.b1" },
          { id: 2, title: "proved", status: "proved", owner: "history-root.b2" },
        ],
      },
    });
    const topics = [
      root,
      makeTopic("history-root.b1", "merged", { parent: "history-root" }),
      makeTopic("history-root.b2", "idle", { parent: "history-root" }),
    ];
    const graph = buildCanvasGraph(topics, EMPTY_FILTERS, {
      mode: "recent",
      hideCompleted: true,
    });
    expect(graph.clusters[0].hiddenBranchCount).toBe(0);
    expect(graph.counts.hiddenBranches).toBe(0);
    expect(graph.counts.hideableBranches).toBe(0);
    const ids = graph.nodes.map((node) => node.id);
    expect(ids).toContain("history-root.b1");
    expect(ids).toContain("history-root.b2");
    expect(ids).toContain("task:history-root:1");
    expect(ids).toContain("task:history-root:2");
  });

  it("applies the same pruning rules to the swimlane layout", () => {
    const root = makeTopic("lane-root", "running", {
      branches: ["lane-root.b1", "lane-root.b2", "lane-root.b3"],
    });
    const b1 = makeTopic("lane-root.b1", "running", { parent: "lane-root" });
    const b2 = makeTopic("lane-root.b2", "merged", {
      parent: "lane-root",
      merged: "2026-12-24T10:10:00Z",
    });
    const b3 = makeTopic("lane-root.b3", "idle", { parent: "lane-root" });
    const topics = [root, b1, b2, b3];

    const hidden = buildCanvasGraph(topics, EMPTY_FILTERS, {
      mode: "active",
      visualMode: "swimlane",
      hideCompleted: true,
    });
    expect(hidden.clusters[0].hiddenBranchCount).toBe(2);
    expect(hidden.counts.hiddenBranches).toBe(2);
    expect(hidden.swimlanes.map((lane) => lane.topic.name)).toEqual([
      "lane-root",
      "lane-root.b1",
    ]);
    assertNoOrphanEdges(hidden);

    const withSelected = buildCanvasGraph(topics, EMPTY_FILTERS, {
      mode: "active",
      visualMode: "swimlane",
      hideCompleted: true,
      keepTopicNames: ["lane-root.b3"],
    });
    expect(withSelected.clusters[0].hiddenBranchCount).toBe(1);
    expect(withSelected.swimlanes.map((lane) => lane.topic.name)).toEqual([
      "lane-root",
      "lane-root.b1",
      "lane-root.b3",
    ]);
  });
});

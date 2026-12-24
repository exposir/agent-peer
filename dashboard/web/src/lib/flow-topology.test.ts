import { describe, expect, it } from "vitest";

import type { OrchestrationNode, OrchestrationPayload } from "../types";
import {
  bezierPath,
  buildTopology,
  formatTickPct,
  modeTone,
  postKindTone,
  resolveAuthorNode,
  timelineWindow,
} from "./flow-topology";

function makeOrchNode(
  name: string,
  role: "root" | "branch",
  agent = "claude",
): OrchestrationNode {
  return {
    name,
    label: name,
    parent: role === "branch" ? "root" : null,
    role,
    agent,
    model: null,
    status: "idle",
    peerState: "merged",
    goal: "goal",
    task: "task",
    summary: "summary",
    turns: 1,
    durationMs: 60_000,
    startAt: "2026-12-24T10:00:00.000Z",
    endAt: "2026-12-24T10:01:00.000Z",
    updatedAt: "2026-12-24T10:01:00.000Z",
    worktreeBranch: null,
    mergedAt: "2026-12-24T10:01:00.000Z",
    closedAt: null,
    quotaFallbackCount: 0,
    isRunning: false,
    runningElapsedSec: null,
    usage: null,
    taskIds: [],
    postCount: 0,
    hasError: false,
  };
}

function makePayload(branchCount: number, withBoard = true): OrchestrationPayload {
  const nodes: OrchestrationNode[] = [
    makeOrchNode("root", "root", "claude"),
    ...Array.from({ length: branchCount }, (_, idx) =>
      makeOrchNode(`root.b${idx + 1}`, "branch", idx % 2 === 0 ? "codex" : "qoder"),
    ),
  ];
  return {
    generatedAt: "2026-12-24T10:02:00.000Z",
    requestedTopic: "root",
    rootTopic: "root",
    mode: "discuss",
    goal: "goal",
    summaryText: "summary",
    stages: [
      { key: "dispatch", label: "派发", status: "done", detail: "ok" },
      { key: "execute", label: "执行", status: "done", detail: "ok" },
      { key: "board", label: "黑板", status: "done", detail: "ok" },
      { key: "converge", label: "收口", status: "done", detail: "ok" },
    ],
    metrics: {
      nodeCount: nodes.length,
      branchCount,
      runningCount: 0,
      failedCount: 0,
      mergedCount: branchCount,
      peakConcurrency: Math.max(1, branchCount),
      wallDurationMs: 60_000,
      medianBranchDurationMs: 30_000,
      postsCount: withBoard ? 1 : 0,
      tasksTotal: withBoard ? 1 : 0,
      tasksDone: withBoard ? 1 : 0,
      converged: true,
      usage: null,
    },
    timeWindow: { startMs: 1000, endMs: 61_000, durationMs: 60_000 },
    nodes,
    edges: [
      { id: "e1", from: "root", to: "root.b1", kind: "dispatch" },
      ...(withBoard
        ? ([
            { id: "e2", from: "root.b1", to: "board", kind: "board_post" },
            { id: "e3", from: "board", to: "converge", kind: "converge" },
          ] as const)
        : []),
    ],
    timeline: [
      {
        id: "s1",
        topic: "root.b1",
        label: "b1",
        agent: "codex",
        model: null,
        round: 1,
        startMs: 2000,
        endMs: 32_000,
        durationMs: 30_000,
        status: "done",
        tokens: 500,
        costUsd: 0.01,
        logFile: "001-codex.log",
        estimated: false,
      },
    ],
    boardTicks: [],
    board: {
      source: "sqlite",
      head: withBoard ? 1 : 0,
      counts: { open: 0, claimed: 0, proved: 1, refuted: 0, split: 0, done: 1 },
      posts: withBoard
        ? [
            {
              seq: 1,
              time: "2026-12-24T10:00:30.000Z",
              from: "codex",
              topic: "root.b1",
              kind: "finding",
              replyTo: null,
              taskId: 1,
              text: "found root cause",
            },
          ]
        : [],
      tasks: [],
    },
    plan: null,
    artifacts: [],
  };
}

describe("flow-topology", () => {
  it("resolves modes, post tones, and author node attribution accurately", () => {
    expect(modeTone("discuss_async")).toBe("blue");
    expect(modeTone("spawn")).toBe("green");
    expect(modeTone("fork")).toBe("amber");
    expect(postKindTone("finding")).toBe("green");
    expect(postKindTone("critique")).toBe("amber");
    expect(postKindTone("verify")).toBe("blue");

    const nodes = makePayload(2).nodes;
    expect(resolveAuthorNode("unknown", nodes, "root.b2")).toBe("root.b2");
    expect(resolveAuthorNode("root.b1", nodes)).toBe("root.b1");
    expect(resolveAuthorNode("qoder", nodes)).toBe("root.b2");
    expect(resolveAuthorNode("nobody", nodes)).toBeNull();
  });

  it("builds 1-column normal topology and 2-column compact topology (>6 branches) with board & converge edges", () => {
    const standard = buildTopology(makePayload(3, true));
    expect(standard.compact).toBe(false);
    expect(standard.hasBoard).toBe(true);
    expect(standard.boardBox).not.toBeNull();
    expect(standard.branchBoxes.size).toBe(3);
    expect(standard.edges.length).toBeGreaterThanOrEqual(3);

    const compact = buildTopology(makePayload(8, false));
    expect(compact.compact).toBe(true);
    expect(compact.hasBoard).toBe(false);
    expect(compact.boardBox).toBeNull();
    expect(compact.branchBoxes.size).toBe(8);
  });

  it("computes clamped tick percentages, fallback timeline windows, and SVG bezier paths", () => {
    expect(formatTickPct(500, 1000, 1000)).toBe(0);
    expect(formatTickPct(1500, 1000, 1000)).toBe(50);
    expect(formatTickPct(5000, 1000, 1000)).toBe(100);
    expect(formatTickPct(1000, 1000, 0)).toBe(0);

    const payload = makePayload(1);
    payload.timeWindow = { startMs: null, endMs: null, durationMs: 0 };
    const win = timelineWindow(payload);
    expect(win.startMs).toBe(2000);
    expect(win.durationMs).toBe(30_000);

    expect(bezierPath({ x: 0, y: 0 }, { x: 100, y: 50 }, false)).toMatch(/^M 0 0 C /);
    expect(bezierPath({ x: 50, y: 0 }, { x: 50, y: 100 }, true)).toMatch(/^M 50 0 C /);
  });
});

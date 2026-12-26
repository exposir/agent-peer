import { describe, expect, it } from "vitest";

import { EMPTY_FILTERS } from "./filters";
import { makeTopic } from "../test/fixtures";
import {
  computeTaskRanks,
  computeTopicStages,
  peerArcPath,
  taskStatusTone,
  topicModeChip,
  topicSandboxMode,
} from "./canvas-dag";
import { buildCanvasGraph, computeFitViewport } from "./canvas-layout";

describe("@partition canvas-dag staged layout, tasks, sandbox zones and peer arcs", () => {
  it("keeps same-depth parallel branches in one structural column regardless of ten-minute gaps", () => {
    const root = makeTopic("stage-root", "running", {
      branches: [
        "stage-root.b1",
        "stage-root.b2",
        "stage-root.b3",
        "stage-root.b4",
      ],
      hasBoard: true,
    });
    const topics = [
      root,
      makeTopic("stage-root.b1", "running", {
        parent: "stage-root",
        sandboxMode: "worktree",
        created: "2026-12-24T10:00:00Z",
      }),
      makeTopic("stage-root.b2", "running", {
        parent: "stage-root",
        sandboxMode: "worktree",
        created: "2026-12-24T10:01:00Z",
      }),
      makeTopic("stage-root.b3", "running", {
        parent: "stage-root",
        sandboxMode: "readonly",
        created: "2026-12-24T10:10:00Z",
      }),
      makeTopic("stage-root.b4", "running", {
        parent: "stage-root",
        sandboxMode: "readonly",
        created: "2026-12-24T10:11:00Z",
      }),
    ];

    const graph = buildCanvasGraph(topics, EMPTY_FILTERS, {
      mode: "active",
    });
    const byId = new Map(graph.nodes.map((node) => [node.id, node]));
    const b1 = byId.get("stage-root.b1")!;
    const b2 = byId.get("stage-root.b2")!;
    const b3 = byId.get("stage-root.b3")!;
    const b4 = byId.get("stage-root.b4")!;

    expect(b1.stage).toBe(0);
    expect(b2.stage).toBe(0);
    expect(b3.stage).toBe(0);
    expect(b4.stage).toBe(0);
    expect(b1.x).toBe(b2.x);
    expect(b2.x).toBe(b3.x);
    expect(b3.x).toBe(b4.x);
    expect(b2.y).toBeGreaterThan(b1.y);
    expect(b3.y).toBeGreaterThan(b2.y);

    expect(graph.stageHeaders).toHaveLength(0);
    expect(graph.edges.some((edge) => edge.kind === "stage-flow")).toBe(false);
    expect(graph.sandboxZones.map((zone) => zone.label)).toEqual([
      "WORKTREE 隔离写域",
      "READONLY 只读域",
    ]);
    expect(graph.sandboxZones[0].x).toBe(graph.sandboxZones[1].x);
  });

  it("pushes inheritFrom chains into successive stages and emits inherit edges", () => {
    const root = makeTopic("inherit-root", "running", {
      branches: [
        "inherit-root.b1",
        "inherit-root.b2",
        "inherit-root.b3",
      ],
    });
    const topics = [
      root,
      makeTopic("inherit-root.b1", "running", {
        parent: "inherit-root",
        created: "2026-12-24T10:00:00Z",
      }),
      makeTopic("inherit-root.b2", "running", {
        parent: "inherit-root",
        created: "2026-12-24T10:00:00Z",
        inheritFrom: "inherit-root.b1",
      }),
      makeTopic("inherit-root.b3", "running", {
        parent: "inherit-root",
        created: "2026-12-24T10:00:00Z",
        inheritFrom: "inherit-root.b2",
      }),
    ];

    const graph = buildCanvasGraph(topics, EMPTY_FILTERS, {
      mode: "active",
    });
    const byId = new Map(graph.nodes.map((node) => [node.id, node]));
    const b1 = byId.get("inherit-root.b1")!;
    const b2 = byId.get("inherit-root.b2")!;
    const b3 = byId.get("inherit-root.b3")!;

    expect(b1.stage).toBe(0);
    expect(b2.stage).toBe(1);
    expect(b3.stage).toBe(2);
    expect(b1.x).toBeLessThan(b2.x);
    expect(b2.x).toBeLessThan(b3.x);
    expect(graph.stageHeaders.map((header) => header.label)).toEqual([
      "阶段 1",
      "阶段 2",
      "阶段 3",
    ]);
    expect(
      graph.edges.some(
        (edge) =>
          edge.kind === "inherit" &&
          edge.fromId === "inherit-root.b1" &&
          edge.toId === "inherit-root.b2",
      ),
    ).toBe(true);
    expect(
      graph.edges.some(
        (edge) =>
          edge.kind === "inherit" &&
          edge.fromId === "inherit-root.b2" &&
          edge.toId === "inherit-root.b3",
      ),
    ).toBe(true);
    expect(topicModeChip(byId.get("inherit-root.b2")!.topic)).toBe("INHERIT");
  });

  it("topologically ranks board tasks and routes depends_on and owner edges between agents and SHARED BOARD", () => {
    const tasks = [
      { id: 1, title: "调研", status: "done", owner: "task-root.b1" },
      {
        id: 2,
        title: "实现",
        status: "claimed",
        owner: "task-root.b2",
        dependsOn: [1],
      },
      {
        id: 3,
        title: "验收",
        status: "open",
        owner: "task-root.b3",
        dependsOn: [2],
      },
      {
        id: 4,
        title: "回归",
        status: "open",
        owner: "task-root",
        dependsOn: [2, 3],
      },
    ];
    const ranks = computeTaskRanks(tasks);
    expect(ranks.get(1)).toBe(0);
    expect(ranks.get(2)).toBe(1);
    expect(ranks.get(3)).toBe(2);
    expect(ranks.get(4)).toBe(3);

    const root = makeTopic("task-root", "running", {
      branches: ["task-root.b1", "task-root.b2", "task-root.b3"],
      hasBoard: true,
      boardSummary: {
        posts: 8,
        tasksTotal: 4,
        tasksDone: 1,
        converged: false,
        convergeState: "pending",
        tasks,
      },
    });
    const topics = [
      root,
      makeTopic("task-root.b1", "running", {
        parent: "task-root",
        created: "2026-12-24T10:00:00Z",
      }),
      makeTopic("task-root.b2", "running", {
        parent: "task-root",
        created: "2026-12-24T10:00:00Z",
      }),
      makeTopic("task-root.b3", "running", {
        parent: "task-root",
        created: "2026-12-24T10:00:00Z",
      }),
    ];

    const graph = buildCanvasGraph(topics, EMPTY_FILTERS, {
      mode: "active",
    });
    const taskNodes = graph.nodes.filter((node) => node.kind === "task");
    expect(taskNodes.map((node) => node.id)).toEqual([
      "task:task-root:1",
      "task:task-root:2",
      "task:task-root:3",
      "task:task-root:4",
    ]);
    expect(taskNodes.map((node) => node.x)).toEqual(
      [...taskNodes.map((node) => node.x)].sort((left, right) => left - right),
    );
    const byId = new Map(graph.nodes.map((node) => [node.id, node]));
    const agents = graph.nodes.filter((node) => node.kind === "child");
    const board = byId.get("board:task-root")!;
    expect(Math.max(...agents.map((node) => node.x))).toBeLessThan(
      taskNodes[0].x,
    );
    expect(taskNodes[taskNodes.length - 1].x).toBeLessThan(board.x);

    expect(byId.get("task-root.b2")!.stage).toBe(1);
    expect(byId.get("task-root.b3")!.stage).toBe(2);
    expect(byId.get("task-root.b1")!.x).toBeLessThan(
      byId.get("task-root.b2")!.x,
    );
    expect(byId.get("task-root.b2")!.x).toBeLessThan(
      byId.get("task-root.b3")!.x,
    );
    expect(graph.stageHeaders.map((header) => header.label)).toEqual([
      "阶段 1",
      "阶段 2",
      "阶段 3",
    ]);
    expect(
      graph.edges.filter((edge) => edge.kind === "stage-flow"),
    ).toHaveLength(2);

    const depEdges = graph.edges.filter((edge) => edge.kind === "task-dep");
    expect(
      depEdges.map((edge) => `${edge.fromId}->${edge.toId}`).sort(),
    ).toEqual(
      [
        "task:task-root:1->task:task-root:2",
        "task:task-root:2->task:task-root:3",
        "task:task-root:2->task:task-root:4",
        "task:task-root:3->task:task-root:4",
      ].sort(),
    );

    const ownerEdges = graph.edges.filter((edge) => edge.kind === "task-owner");
    expect(ownerEdges).toHaveLength(4);
    expect(
      ownerEdges.some(
        (edge) =>
          edge.fromId === "task-root.b2" &&
          edge.toId === "task:task-root:2",
      ),
    ).toBe(true);

    const boardTaskEdge = graph.edges.find(
      (edge) =>
        edge.kind === "board" &&
        edge.fromId === "task:task-root:4" &&
        edge.toId === "board:task-root",
    );
    expect(boardTaskEdge).toBeTruthy();
  });

  it("guards cyclic task dependencies with finite ranks and status tones", () => {
    const ranks = computeTaskRanks([
      { id: 1, title: "A", status: "open", dependsOn: [2] },
      { id: 2, title: "B", status: "refuted", dependsOn: [1] },
    ]);
    expect(Number.isFinite(ranks.get(1))).toBe(true);
    expect(Number.isFinite(ranks.get(2))).toBe(true);
    expect(taskStatusTone("open")).toBe("amber");
    expect(taskStatusTone("claimed")).toBe("blue");
    expect(taskStatusTone("proved")).toBe("green");
    expect(taskStatusTone("refuted")).toBe("red");
    expect(taskStatusTone("done")).toBe("green");
  });

  it("groups consecutive worktree and readonly siblings into sandbox zone frames", () => {
    const root = makeTopic("zone-root", "running", {
      branches: [
        "zone-root.b1",
        "zone-root.b2",
        "zone-root.b3",
        "zone-root.b4",
        "zone-root.b5",
      ],
    });
    const topics = [
      root,
      makeTopic("zone-root.b1", "running", {
        parent: "zone-root",
        sandboxMode: "worktree",
      }),
      makeTopic("zone-root.b2", "running", {
        parent: "zone-root",
        sandboxMode: "worktree",
      }),
      makeTopic("zone-root.b3", "running", {
        parent: "zone-root",
        sandboxMode: "shared",
      }),
      makeTopic("zone-root.b4", "running", {
        parent: "zone-root",
        sandboxMode: "readonly",
      }),
      makeTopic("zone-root.b5", "running", {
        parent: "zone-root",
        readonly: true,
      }),
    ];

    const graph = buildCanvasGraph(topics, EMPTY_FILTERS, {
      mode: "active",
    });
    expect(graph.sandboxZones).toHaveLength(2);
    const worktree = graph.sandboxZones.find((zone) => zone.mode === "worktree")!;
    const readonly = graph.sandboxZones.find((zone) => zone.mode === "readonly")!;
    expect(worktree.label).toBe("WORKTREE 隔离写域");
    expect(readonly.label).toBe("READONLY 只读域");
    expect(worktree.y).toBeLessThan(readonly.y);
    expect(topicSandboxMode(topics[1])).toBe("worktree");
    expect(topicSandboxMode(topics[5])).toBe("readonly");
    expect(topicModeChip(topics[1])).toBe("WORKTREE");
    expect(topicModeChip(topics[4])).toBe("READONLY");

    const single = buildCanvasGraph(
      [
        makeTopic("zone-single", "running", {
          branches: ["zone-single.b1"],
        }),
        makeTopic("zone-single.b1", "running", {
          parent: "zone-single",
          sandboxMode: "worktree",
        }),
      ],
      EMPTY_FILTERS,
      { mode: "active" },
    );
    expect(single.sandboxZones).toHaveLength(0);
  });

  it("renders peer interaction arcs from boardSummary.peerLinks with kind and count labels", () => {
    const root = makeTopic("peer-root", "running", {
      branches: ["peer-root.b1", "peer-root.b2"],
      hasBoard: true,
      boardSummary: {
        posts: 6,
        tasksTotal: 0,
        tasksDone: 0,
        converged: false,
        convergeState: "pending",
        peerLinks: [
          {
            fromTopic: "peer-root.b1",
            toTopic: "peer-root.b2",
            kind: "review",
            count: 2,
          },
          {
            fromTopic: "peer-root.b2",
            toTopic: "peer-root",
            kind: "finding",
            count: 1,
          },
          {
            fromTopic: "peer-root.b1",
            toTopic: "missing-topic",
            kind: "review",
            count: 1,
          },
        ],
      },
    });
    const topics = [
      root,
      makeTopic("peer-root.b1", "running", { parent: "peer-root" }),
      makeTopic("peer-root.b2", "running", { parent: "peer-root" }),
    ];
    const graph = buildCanvasGraph(topics, EMPTY_FILTERS, {
      mode: "active",
    });
    const arcs = graph.edges.filter((edge) => edge.kind === "peer-arc");
    expect(arcs).toHaveLength(2);
    expect(arcs.find((edge) => edge.label === "review · 2")).toMatchObject({
      fromId: "peer-root.b1",
      toId: "peer-root.b2",
      dashed: true,
      count: 2,
    });
    expect(arcs.find((edge) => edge.label === "finding")).toMatchObject({
      fromId: "peer-root.b2",
      toId: "peer-root",
    });

    const arc = peerArcPath(
      { x: 100, y: 100, width: 200, height: 100 },
      { x: 400, y: 100, width: 200, height: 100 },
    );
    expect(arc.d.startsWith("M ")).toBe(true);
    expect(Number.isFinite(arc.midX)).toBe(true);
    expect(Number.isFinite(arc.midY)).toBe(true);
  });

  it("computes stage floors directly from inheritFrom and claimed dependent tasks", () => {
    const result = computeTopicStages(
      [
        makeTopic("root.b1", "running", {
          parent: "root",
          created: "2026-12-24T10:00:00Z",
        }),
        makeTopic("root.b2", "running", {
          parent: "root",
          created: "2026-12-24T10:00:00Z",
          inheritFrom: "root.b1",
        }),
      ],
      {
        root: makeTopic("root", "running"),
        clusterId: "root",
        tasks: [
          {
            id: 1,
            title: "A",
            status: "done",
            owner: "root.b1",
          },
          {
            id: 2,
            title: "B",
            status: "open",
            owner: "root.b2",
            dependsOn: [1],
          },
          {
            id: 3,
            title: "C",
            status: "open",
            owner: "root.b2",
            dependsOn: [2],
          },
        ],
      },
    );
    expect(result.stages.get("root.b1")).toBe(0);
    expect(result.stages.get("root.b2")).toBe(2);
    expect(result.inheritEdges).toEqual([
      { fromName: "root.b1", toName: "root.b2" },
    ]);
  });

  it("lays out multi-round swimlane lifelines on a real timeline with parallel columns and R1/R2 blocks", () => {
    const t0 = Date.parse("2026-12-24T10:00:00Z");
    const root = makeTopic("swim-root", "running", {
      branches: ["swim-root.b1", "swim-root.b2"],
      created: "2026-12-24T10:00:00Z",
      turns: 1,
      roundTimes: [{ round: 1, mtimeMs: t0 }],
      hasBoard: true,
      boardSummary: {
        posts: 4,
        tasksTotal: 0,
        tasksDone: 0,
        converged: false,
        convergeState: "pending",
        peerLinks: [
          {
            fromTopic: "swim-root.b1",
            toTopic: "swim-root.b2",
            kind: "review",
            count: 2,
          },
        ],
      },
    });
    const topics = [
      root,
      makeTopic("swim-root.b1", "running", {
        parent: "swim-root",
        sandboxMode: "worktree",
        created: "2026-12-24T10:00:00Z",
        turns: 2,
        roundTimes: [
          { round: 1, mtimeMs: t0 },
          { round: 2, mtimeMs: t0 + 120_000 },
        ],
      }),
      makeTopic("swim-root.b2", "running", {
        parent: "swim-root",
        sandboxMode: "readonly",
        created: "2026-12-24T10:00:05Z",
        inheritFrom: "swim-root.b1",
        turns: 2,
        roundTimes: [
          { round: 1, mtimeMs: t0 + 5_000 },
          { round: 2, mtimeMs: t0 + 125_000 },
        ],
      }),
    ];
    const graph = buildCanvasGraph(topics, EMPTY_FILTERS, {
      mode: "active",
      visualMode: "swimlane",
    });
    expect(graph.visualMode).toBe("swimlane");
    expect(graph.swimlanes.map((lane) => lane.roleLabel)).toEqual([
      "ROOT",
      "WORKTREE",
      "READONLY",
    ]);
    expect(graph.swimlanes[1].y).toBeGreaterThan(graph.swimlanes[0].y);
    const byId = new Map(graph.nodes.map((node) => [node.id, node]));
    const rootRound = byId.get("swim-root")!;
    const b1r1 = byId.get("swim-root.b1#r1")!;
    const b1r2 = byId.get("swim-root.b1#r2")!;
    const b2r1 = byId.get("swim-root.b2#r1")!;
    const b2r2 = byId.get("swim-root.b2#r2")!;
    expect(rootRound.roundIndex).toBe(1);
    expect(b1r1.roundIndex).toBe(1);
    expect(b1r2.roundIndex).toBe(2);
    expect(b2r2.roundIndex).toBe(2);
    expect(b1r1.x).toBe(rootRound.x);
    expect(b2r1.x).toBe(b1r1.x);
    expect(b1r2.x).toBe(b2r2.x);
    expect(b1r2.x).toBeGreaterThan(b1r1.x);
    expect(b1r2.y).toBe(b1r1.y);
    expect(b2r2.y).toBe(b2r1.y);

    const lifelines = graph.edges.filter((edge) => edge.kind === "lifeline");
    expect(lifelines.map((edge) => `${edge.fromId}->${edge.toId}`)).toEqual([
      "swim-root.b1#r1->swim-root.b1#r2",
      "swim-root.b2#r1->swim-root.b2#r2",
    ]);
    expect(lifelines.every((edge) => edge.dashed && edge.label === "idle")).toBe(
      true,
    );
    expect(
      graph.edges.some(
        (edge) =>
          edge.kind === "dispatch" &&
          edge.fromId === "swim-root" &&
          edge.toId === "swim-root.b1#r1",
      ),
    ).toBe(true);
    const peerArc = graph.edges.find((edge) => edge.kind === "peer-arc");
    expect(peerArc).toMatchObject({
      fromId: "swim-root.b1#r2",
      toId: "swim-root.b2#r2",
      label: "review · 2",
      dashed: true,
    });
    expect(
      graph.edges.find((edge) => edge.kind === "inherit"),
    ).toMatchObject({
      fromId: "swim-root.b1#r1",
      toId: "swim-root.b2#r1",
      dashed: true,
    });
    expect(graph.stageHeaders).toHaveLength(2);
    expect(graph.stageHeaders.map((header) => header.label)).toEqual([
      "12-24 18:00",
      "12-24 18:02",
    ]);
    expect(graph.edges.some((edge) => edge.kind === "stage-flow")).toBe(false);
  });

  it("groups sandbox zones strictly within each sub-column without bleeding across sub-columns", () => {
    const names = Array.from({ length: 10 }, (_, idx) => `subcol-root.b${idx + 1}`);
    const modes: Array<"worktree" | "shared" | "readonly"> = [
      "worktree",
      "worktree",
      "shared",
      "worktree",
      "worktree",
      "worktree",
      "worktree",
      "worktree",
      "readonly",
      "readonly",
    ];
    const topics = [
      makeTopic("subcol-root", "running", { branches: names }),
      ...names.map((name, idx) =>
        makeTopic(name, "running", {
          parent: "subcol-root",
          sandboxMode: modes[idx],
          created: `2026-12-24T10:00:0${idx}Z`,
        }),
      ),
    ];
    const graph = buildCanvasGraph(topics, EMPTY_FILTERS, { mode: "active" });
    const byId = new Map(graph.nodes.map((node) => [node.id, node]));
    const sharedNode = byId.get("subcol-root.b3")!;
    const worktreeZones = graph.sandboxZones.filter((z) => z.mode === "worktree");
    const readonlyZones = graph.sandboxZones.filter((z) => z.mode === "readonly");
    expect(readonlyZones).toHaveLength(1);
    expect(worktreeZones.length).toBeGreaterThanOrEqual(2);
    for (const zone of worktreeZones) {
      const overlapsShared =
        sharedNode.x < zone.x + zone.width &&
        sharedNode.x + sharedNode.width > zone.x &&
        sharedNode.y < zone.y + zone.height &&
        sharedNode.y + sharedNode.height > zone.y;
      expect(overlapsShared).toBe(false);
    }
  });

  it("labels synthetic host children as SHARED instead of WORKTREE in swimlane mode", () => {
    const topics = [
      makeTopic("standalone-1", "running", {
        cwd: "/repo/a",
        repoName: "a",
        created: "2026-12-24T10:00:00Z",
      }),
      makeTopic("standalone-2", "running", {
        cwd: "/repo/a",
        repoName: "a",
        created: "2026-12-24T10:00:10Z",
      }),
    ];
    const scopes = [
      {
        scope: "agy-host-swim",
        lastAgent: "claude",
        current: { claude: "standalone-2" },
        topics: ["standalone-1", "standalone-2"],
      },
    ];
    const graph = buildCanvasGraph(topics, EMPTY_FILTERS, {
      mode: "active",
      visualMode: "swimlane",
      scopes,
    });
    expect(graph.swimlanes.map((lane) => lane.roleLabel)).toEqual([
      "ROOT",
      "SHARED",
      "SHARED",
    ]);
  });

  it("wraps long serial task chains into compact bands so Fit never clips and drops self-loop task deps", () => {
    const serialTasks = Array.from({ length: 18 }, (_, idx) => ({
      id: idx + 1,
      title: `Step ${idx + 1}`,
      status: idx === 0 ? "done" : "open",
      dependsOn: idx === 0 ? [1] : [idx],
    }));
    const root = makeTopic("chain-root", "running", {
      branches: ["chain-root.b1"],
      hasBoard: true,
      boardSummary: {
        posts: 2,
        tasksTotal: 18,
        tasksDone: 1,
        converged: false,
        convergeState: "pending",
        tasks: serialTasks,
      },
    });
    const graph = buildCanvasGraph(
      [root, makeTopic("chain-root.b1", "running", { parent: "chain-root" })],
      EMPTY_FILTERS,
      { mode: "active" },
    );
    const taskNodes = graph.nodes.filter((n) => n.kind === "task");
    expect(taskNodes).toHaveLength(18);
    expect(new Set(taskNodes.map((n) => n.y)).size).toBeGreaterThanOrEqual(3);
    expect(
      graph.edges.some((e) => e.kind === "task-dep" && e.fromId === e.toId),
    ).toBe(false);
    const fit = computeFitViewport(graph.bounds, 1000, 700);
    expect(graph.bounds.width * fit.scale).toBeLessThanOrEqual(1000);
  });

  it("separates parallel peer arcs with curveOffset and keeps stage headers above zone labels", () => {
    const a = { x: 100, y: 100, width: 200, height: 100 };
    const b = { x: 420, y: 100, width: 200, height: 100 };
    const arcNeg = peerArcPath(a, b, -24);
    const arcPos = peerArcPath(a, b, 24);
    expect(arcNeg.d).not.toBe(arcPos.d);
    expect(arcNeg.midY).not.toBe(arcPos.midY);

    const root = makeTopic("gap-root", "running", {
      branches: ["gap-root.b1", "gap-root.b2", "gap-root.b3", "gap-root.b4"],
      hasBoard: true,
      boardSummary: {
        posts: 3,
        tasksTotal: 3,
        tasksDone: 1,
        converged: false,
        convergeState: "pending",
        tasks: [
          { id: 1, title: "A", status: "done", owner: "gap-root.b1" },
          {
            id: 2,
            title: "B",
            status: "claimed",
            owner: "gap-root.b3",
            dependsOn: [1],
          },
          {
            id: 3,
            title: "C",
            status: "open",
            owner: "gap-root.b4",
            dependsOn: [1],
          },
        ],
      },
    });
    const graph = buildCanvasGraph(
      [
        root,
        makeTopic("gap-root.b1", "running", {
          parent: "gap-root",
          sandboxMode: "worktree",
          created: "2026-12-24T10:00:00Z",
        }),
        makeTopic("gap-root.b2", "running", {
          parent: "gap-root",
          sandboxMode: "worktree",
          created: "2026-12-24T10:00:10Z",
        }),
        makeTopic("gap-root.b3", "running", {
          parent: "gap-root",
          sandboxMode: "readonly",
          created: "2026-12-24T10:05:00Z",
        }),
        makeTopic("gap-root.b4", "running", {
          parent: "gap-root",
          sandboxMode: "readonly",
          created: "2026-12-24T10:06:00Z",
        }),
      ],
      EMPTY_FILTERS,
      { mode: "active" },
    );
    expect(graph.stageHeaders.map((header) => header.label)).toEqual([
      "阶段 1",
      "阶段 2",
    ]);
    const header = graph.stageHeaders[0]!;
    expect(graph.sandboxZones.length).toBeGreaterThanOrEqual(2);
    for (const zone of graph.sandboxZones) {
      expect(zone.y - 9).toBeGreaterThan(header.y + header.height);
    }
  });
});

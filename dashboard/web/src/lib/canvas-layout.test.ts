import { describe, expect, it } from "vitest";

import {
  bezierEdgePath,
  buildCanvasGraph,
  computeFitViewport,
} from "./canvas-layout";
import { stableCreatedMs, timestampMs } from "./canvas-geometry";
import { buildTopicHierarchy } from "./hierarchy";
import { EMPTY_FILTERS } from "./filters";
import { makeTopic } from "../test/fixtures";

describe("@partition canvas-layout DAG engine", () => {
  it("filters active mode to running/attention/unmerged families and keeps recent mode populated", () => {
    const topics = [
      makeTopic("live-root", "idle", {
        branches: ["live-root.b1", "live-root.b2"],
        hasBoard: true,
        updatedAt: "2026-12-24T10:00:00Z",
      }),
      makeTopic("live-root.b1", "running", {
        parent: "live-root",
        updatedAt: "2026-12-24T10:05:00Z",
      }),
      makeTopic("live-root.b2", "idle", {
        parent: "live-root",
        updatedAt: "2026-12-24T10:02:00Z",
      }),
      makeTopic("done-root", "merged", {
        branches: ["done-root.b1"],
        updatedAt: "2026-12-24T09:00:00Z",
      }),
      makeTopic("done-root.b1", "merged", {
        parent: "done-root",
        updatedAt: "2026-12-24T09:01:00Z",
      }),
      makeTopic("solo-idle", "idle", {
        updatedAt: "2026-12-24T08:00:00Z",
      }),
    ];

    const activeGraph = buildCanvasGraph(topics, EMPTY_FILTERS, {
      mode: "active",
      boardScope: "roots",
    });
    expect(activeGraph.clusters.map((c) => c.id)).toEqual(["live-root"]);
    expect(activeGraph.counts.activeClusters).toBe(1);
    expect(activeGraph.counts.recentClusters).toBe(3);
    expect(activeGraph.counts.runningNodes).toBe(1);

    // Root + 2 children + 1 Shared Blackboard hub
    expect(activeGraph.nodes.map((n) => n.id)).toEqual([
      "live-root",
      "live-root.b1",
      "live-root.b2",
      "board:live-root",
    ]);
    // Animated dispatch + board edges for the running child
    const runningDispatch = activeGraph.edges.find(
      (e) => e.id === "dispatch:live-root->live-root.b1",
    );
    expect(runningDispatch).toMatchObject({
      tone: "green",
      animated: true,
    });

    const recentGraph = buildCanvasGraph(topics, EMPTY_FILTERS, {
      mode: "recent",
      boardScope: "orchestrated",
    });
    // Excludes solo-idle when boardScope === "orchestrated"
    expect(new Set(recentGraph.clusters.map((c) => c.id))).toEqual(
      new Set(["live-root", "done-root"]),
    );
  });

  it("keeps cluster and child coordinates strictly invariant across rapid live updatedAt/status ticks", () => {
    const buildTick = (
      updatedTimes: Record<string, string>,
      statusOverrides: Record<string, "running" | "stalled" | "idle"> = {},
      reverseInput = false,
    ) => {
      const list = [
        makeTopic("fork-20261224-165757", "idle", {
          created: "2026-12-24T16:57:57Z",
          updatedAt: updatedTimes.fork,
          branches: [
            "fork-20261224-165757.b1-world",
            "fork-20261224-165757.b2-china",
            "fork-20261224-165757.b3-ai",
          ],
          hasBoard: true,
        }),
        makeTopic("fork-20261224-165757.b1-world", statusOverrides.b1 ?? "running", {
          parent: "fork-20261224-165757",
          updatedAt: updatedTimes.b1,
        }),
        makeTopic("fork-20261224-165757.b2-china", statusOverrides.b2 ?? "running", {
          parent: "fork-20261224-165757",
          updatedAt: updatedTimes.b2,
        }),
        makeTopic("fork-20261224-165757.b3-ai", statusOverrides.b3 ?? "running", {
          parent: "fork-20261224-165757",
          updatedAt: updatedTimes.b3,
        }),
        makeTopic("ens-run-a", "running", {
          created: "2026-12-24T16:50:00Z",
          updatedAt: updatedTimes.a,
        }),
        makeTopic("ens-run-b", "running", {
          created: "2026-12-24T16:55:00Z",
          updatedAt: updatedTimes.b,
        }),
        makeTopic("qoder-deadlock", "deadlock", {
          created: "2026-12-24T12:00:00Z",
          updatedAt: updatedTimes.d,
        }),
      ];
      return buildCanvasGraph(reverseInput ? [...list].reverse() : list, EMPTY_FILTERS, {
        mode: "active",
      });
    };

    const tick1 = buildTick({
      d: "2026-12-24T12:00:00Z",
      a: "2026-12-24T16:58:01Z",
      b: "2026-12-24T16:58:02Z",
      fork: "2026-12-24T16:58:00Z",
      b1: "2026-12-24T16:58:05Z",
      b2: "2026-12-24T16:58:03Z",
      b3: "2026-12-24T16:58:01Z",
    });

    // Tick 2: completely reversed updatedAt timestamps + reversed input order + b1 finishes while b3 stalls
    const tick2 = buildTick(
      {
        d: "2026-12-24T12:00:00Z",
        a: "2026-12-24T16:59:20Z",
        b: "2026-12-24T16:59:10Z",
        fork: "2026-12-24T16:58:00Z",
        b1: "2026-12-24T16:58:05Z",
        b2: "2026-12-24T16:59:18Z",
        b3: "2026-12-24T16:59:25Z",
      },
      { b1: "idle", b3: "stalled" },
      true,
    );

    const clusterCoords = (g: ReturnType<typeof buildCanvasGraph>) =>
      g.clusters.map((c) => [c.id, c.x, c.y]);
    const nodeCoords = (g: ReturnType<typeof buildCanvasGraph>) =>
      g.nodes.map((n) => [n.id, n.x, n.y]);

    expect(clusterCoords(tick2)).toEqual(clusterCoords(tick1));
    expect(nodeCoords(tick2)).toEqual(nodeCoords(tick1));

    // Children inside fork-20261224-165757 stay strictly ordered b1 -> b2 -> b3 top-to-bottom
    const childNodes = tick2.nodes.filter(
      (n) => n.clusterId === "fork-20261224-165757" && n.kind === "child",
    );
    expect(childNodes.map((n) => n.id)).toEqual([
      "fork-20261224-165757.b1-world",
      "fork-20261224-165757.b2-china",
      "fork-20261224-165757.b3-ai",
    ]);
    expect(childNodes[0].y).toBeLessThan(childNodes[1].y);
    expect(childNodes[1].y).toBeLessThan(childNodes[2].y);
  });

  it("supports multi-depth nested routes and expands cluster bounds when nodes or clusters are dragged", () => {
    const topics = [
      makeTopic("root", "running", {
        branches: ["root.b1"],
      }),
      makeTopic("root.b1", "running", {
        parent: "root",
        branches: ["root.b1.c1"],
      }),
      makeTopic("root.b1.c1", "running", {
        parent: "root.b1",
      }),
    ];

    const base = buildCanvasGraph(topics, EMPTY_FILTERS, {
      mode: "active",
    });
    const grandChild = base.nodes.find((n) => n.id === "root.b1.c1");
    expect(grandChild?.depth).toBe(2);
    expect(grandChild?.routePath).toEqual(["root", "root.b1", "root.b1.c1"]);
    expect(
      base.edges.some((e) => e.id === "dispatch:root.b1->root.b1.c1"),
    ).toBe(true);

    const moved = buildCanvasGraph(topics, EMPTY_FILTERS, {
      mode: "active",
      clusterOffsets: { root: { dx: 120, dy: 40 } },
      nodeOffsets: { "root.b1.c1": { dx: 420, dy: 180 } },
    });
    const movedGrandChild = moved.nodes.find((n) => n.id === "root.b1.c1")!;
    expect(movedGrandChild.x).toBe(grandChild!.x + 540);
    expect(movedGrandChild.y).toBe(grandChild!.y + 220);
    expect(moved.clusters[0].width).toBeGreaterThan(base.clusters[0].width);
    expect(moved.clusters[0].height).toBeGreaterThan(base.clusters[0].height);
  });

  it("computes bounded fit viewports and cubic bezier edge paths", () => {
    const fit = computeFitViewport(
      { minX: 0, minY: 0, maxX: 1600, maxY: 900, width: 1600, height: 900 },
      800,
      600,
    );
    expect(fit.scale).toBeGreaterThanOrEqual(0.22);
    expect(fit.scale).toBeLessThanOrEqual(1.05);

    const path = bezierEdgePath(
      { x: 100, y: 100, width: 200, height: 100 },
      { x: 400, y: 200, width: 200, height: 100 },
    );
    expect(path.startsWith("M 300 150 C ")).toBe(true);
    expect(path.endsWith(", 400 250")).toBe(true);
  });

  it("groups concurrent standalone topics from the same host scope into a synthetic Host Coordinator cluster and splits distant waves", () => {
    const topics = [
      // Wave 1 (16:17, idle)
      makeTopic("claude-20261224-161728", "idle", {
        cwd: "/Users/expo/ai-home/repos/meego-all",
        repoName: "meego-all",
        created: "2026-12-24T16:17:28Z",
        updatedAt: "2026-12-24T16:25:00Z",
      }),
      makeTopic("claude-20261224-161729", "idle", {
        cwd: "/Users/expo/ai-home/repos/meego-all",
        repoName: "meego-all",
        created: "2026-12-24T16:17:29Z",
        updatedAt: "2026-12-24T16:26:00Z",
      }),
      // Wave 2 (17:12, 55 min later, 4 running)
      makeTopic("claude-20261224-171258", "running", {
        cwd: "/Users/expo/ai-home/repos/meego-all",
        repoName: "meego-all",
        created: "2026-12-24T17:12:58Z",
        updatedAt: "2026-12-24T17:20:00Z",
      }),
      makeTopic("claude-20261224-171258-2", "running", {
        cwd: "/Users/expo/ai-home/repos/meego-all",
        repoName: "meego-all",
        created: "2026-12-24T17:12:58Z",
        updatedAt: "2026-12-24T17:20:01Z",
      }),
      makeTopic("claude-20261224-171259", "running", {
        cwd: "/Users/expo/ai-home/repos/meego-all",
        repoName: "meego-all",
        created: "2026-12-24T17:12:59Z",
        updatedAt: "2026-12-24T17:20:02Z",
      }),
      makeTopic("claude-20261224-171301", "running", {
        cwd: "/Users/expo/ai-home/repos/meego-all",
        repoName: "meego-all",
        created: "2026-12-24T17:13:01Z",
        updatedAt: "2026-12-24T17:20:03Z",
      }),
      // Single unrelated solo topic (must stay solo, NOT grouped)
      makeTopic("claude-20261224-165918", "running", {
        cwd: "/Users/expo/ai-home/repos/cloudflare-page",
        repoName: "cloudflare-page",
        created: "2026-12-24T16:59:18Z",
        updatedAt: "2026-12-24T17:20:04Z",
      }),
      // Two ensemble workers sharing one worktree
      makeTopic("ens-run_aaa", "running", {
        cwd: "/Users/expo/.ensemble/worktrees/run_9ccf15a3",
        repoName: "run_9ccf15a3",
        created: "2026-12-24T17:15:00Z",
        updatedAt: "2026-12-24T17:20:05Z",
      }),
      makeTopic("ens-run_bbb", "running", {
        cwd: "/Users/expo/.ensemble/worktrees/run_9ccf15a3",
        repoName: "run_9ccf15a3",
        created: "2026-12-24T17:15:30Z",
        updatedAt: "2026-12-24T17:20:06Z",
      }),
    ];

    const scopes = [
      {
        scope: "agy-10de8786-ec8b-4c87-be00-42028f8005cd",
        lastAgent: "claude",
        current: { claude: "claude-20261224-171301" },
        topics: [
          "claude-20261224-161728",
          "claude-20261224-161729",
          "claude-20261224-171258",
          "claude-20261224-171258-2",
          "claude-20261224-171259",
          "claude-20261224-171301",
        ],
      },
      {
        scope: "agy-other",
        lastAgent: "claude",
        current: { claude: "claude-20261224-165918" },
        topics: ["claude-20261224-165918"],
      },
    ];

    // Active mode + orchestrated scope keeps executing solo cloudflare-page visible,
    // alongside the synthesized multi-peer host cluster (4 meego-all) and ensemble cluster (2 workers)
    const activeOrch = buildCanvasGraph(topics, EMPTY_FILTERS, {
      mode: "active",
      boardScope: "orchestrated",
      scopes,
    });
    expect(activeOrch.clusters).toHaveLength(3);
    const hostCluster = activeOrch.clusters.find((c) =>
      c.id.includes("agy-10de8786"),
    )!;
    expect(hostCluster.isSyntheticHost).toBe(true);
    expect(hostCluster.rollup.counts.total).toBe(4);
    const ensCluster = activeOrch.clusters.find((c) =>
      c.id.includes("ensemble:run_9ccf15a3"),
    )!;
    expect(ensCluster.root.displayTitle).toBe("Ensemble · run_9ccf15a3");
    expect(
      activeOrch.clusters.some((c) => c.id.includes("agy-other")),
    ).toBe(true);
    expect(activeOrch.counts.runningNodes).toBe(7);
    expect(
      activeOrch.nodes.some((n) => n.kind === "board"),
    ).toBe(false);

    // Active mode + default `roots` scope ALSO wraps 1-peer host-scoped topic under its Host Coordinator
    // (eliminates the `>= 2` special case so 1-peer dispatches clearly show Main Agent -> 1 sub-peer!)
    const activeRoots = buildCanvasGraph(topics, EMPTY_FILTERS, {
      mode: "active",
      boardScope: "roots",
      scopes,
    });
    expect(activeRoots.clusters).toHaveLength(3);
    const singlePeerCluster = activeRoots.clusters.find((c) =>
      c.id.includes("agy-other"),
    )!;
    expect(singlePeerCluster.isSyntheticHost).toBe(true);
    expect(singlePeerCluster.rollup.counts.total).toBe(1);
    const singlePeerNodes = activeRoots.nodes.filter(
      (n) => n.clusterId === singlePeerCluster.id,
    );
    expect(singlePeerNodes.map((n) => n.kind)).toEqual(["host", "child"]);
    expect(
      activeRoots.edges.filter((e) => e.clusterId === singlePeerCluster.id),
    ).toHaveLength(1);

    // Recent mode separates Wave 1 (16:17, 2 workers) and Wave 2 (17:12, 4 workers)
    const recentAll = buildCanvasGraph(topics, EMPTY_FILTERS, {
      mode: "recent",
      boardScope: "orchestrated",
      scopes,
    });
    const agyWaves = recentAll.clusters.filter((c) =>
      c.id.includes("agy-10de8786"),
    );
    expect(agyWaves).toHaveLength(2);
    expect(agyWaves.map((w) => w.rollup.counts.total).sort()).toEqual([2, 4]);
  });

  it("keeps executing solo topics visible in active mode under orchestrated scope while separating pending merges from running work", () => {
    const solo = makeTopic("claude-20261224-180000", "running", {
      cwd: "/work/repo",
      repoName: "repo",
      displayTitle: "单节点巡检",
    });
    const scopes = [
      {
        scope: "agy-solo",
        lastAgent: "claude",
        current: { claude: solo.name },
        topics: [solo.name],
      },
    ];
    const active = buildCanvasGraph([solo], EMPTY_FILTERS, {
      mode: "active",
      boardScope: "orchestrated",
      scopes,
    });
    expect(active.clusters).toHaveLength(1);
    expect(active.clusters[0].isSyntheticHost).toBe(true);
    expect(active.counts.runningClusters).toBe(1);
    expect(active.counts.pendingClusters).toBe(0);
    expect(active.counts.runningNodes).toBe(1);
    expect(active.nodes.some((node) => node.topic?.name === solo.name)).toBe(
      true,
    );

    // Orchestrated recent mode still keeps multi-peer scope only.
    const recent = buildCanvasGraph([solo], EMPTY_FILTERS, {
      mode: "recent",
      boardScope: "orchestrated",
      scopes,
    });
    expect(recent.clusters).toHaveLength(0);

    const pendingRoot = makeTopic("pending-root", "idle", {
      branches: ["pending-root.b1"],
    });
    const pendingChild = makeTopic("pending-root.b1", "unmerged", {
      parent: "pending-root",
    });
    const pending = buildCanvasGraph([pendingRoot, pendingChild], EMPTY_FILTERS, {
      mode: "active",
    });
    expect(pending.clusters).toHaveLength(1);
    expect(pending.counts.activeClusters).toBe(1);
    expect(pending.counts.runningClusters).toBe(0);
    expect(pending.counts.pendingClusters).toBe(1);
    expect(pending.counts.runningNodes).toBe(0);
  });

  it("selects recent clusters by latestUpdatedAt before multi-branch bonus so just-finished work stays visible", () => {
    const topics = [
      makeTopic("old-multi", "idle", {
        created: "2026-12-24T09:00:00Z",
        updatedAt: "2026-12-24T10:00:00Z",
        branches: ["old-multi.b1"],
      }),
      makeTopic("old-multi.b1", "idle", {
        parent: "old-multi",
        updatedAt: "2026-12-24T10:00:00Z",
      }),
      makeTopic("fresh-solo", "idle", {
        created: "2026-12-24T09:30:00Z",
        updatedAt: "2026-12-24T12:00:00Z",
      }),
    ];
    const recent = buildCanvasGraph(topics, EMPTY_FILTERS, {
      mode: "recent",
      boardScope: "roots",
      recentLimit: 1,
    });
    expect(recent.clusters.map((cluster) => cluster.id)).toEqual(["fresh-solo"]);
  });

  it("parses Go CST timestamps as +08:00 across canvas geometry and family rollups", () => {
    const cstMs = Date.UTC(2026, 11, 25, 2, 0, 0);
    expect(timestampMs("2026-12-25 10:00:00 CST")).toBe(cstMs);
    expect(timestampMs("2026-12-25T10:00:00+08:00")).toBe(cstMs);
    expect(
      stableCreatedMs(
        makeTopic("cst-created", "idle", {
          created: "2026-12-25 10:00:00 CST",
        }),
      ),
    ).toBe(cstMs);

    const root = makeTopic("root", "idle", {
      branches: ["root.a", "root.b"],
    });
    const olderCst = makeTopic("root.a", "idle", {
      parent: "root",
      updatedAt: "2026-12-25 10:00:00 CST",
    });
    const newerIso = makeTopic("root.b", "idle", {
      parent: "root",
      updatedAt: "2026-12-25T11:00:00+08:00",
    });
    const hierarchy = buildTopicHierarchy([root, olderCst, newerIso]);
    const rollup = hierarchy.rollups.get("root")!;
    expect(rollup.descendants.map((child) => child.name)).toEqual([
      "root.b",
      "root.a",
    ]);
    expect(rollup.latestUpdatedAt).toBe("2026-12-25T11:00:00+08:00");
  });
});

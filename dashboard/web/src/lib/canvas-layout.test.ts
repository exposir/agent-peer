import { describe, expect, it } from "vitest";

import {
  bezierEdgePath,
  buildCanvasGraph,
  computeFitViewport,
} from "./canvas-layout";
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
});

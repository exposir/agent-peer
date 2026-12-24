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
    expect(recentGraph.clusters.map((c) => c.id)).toEqual([
      "live-root",
      "done-root",
    ]);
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

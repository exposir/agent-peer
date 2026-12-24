import { describe, expect, it } from "vitest";

import type { TopicSummary } from "../types";
import { EMPTY_FILTERS } from "./filters";
import { buildTopicTree, countTreeNodes, filterTopicTree } from "./tree";

function topic(name: string, parent: string | null = null, branches: string[] = []): TopicSummary {
  return {
    name,
    parent,
    branches,
    status: "idle",
    agent: "codex",
    session: null,
    cwd: "/repo",
    repoName: "repo",
    created: null,
    updatedAt: "2026-12-03T10:00:00.000Z",
    turns: 0,
    merged: null,
    hasPlan: false,
    quotaFallbackCount: 0,
    metaMissing: false,
    deadlock: null,
    running: null,
  };
}

describe("tree view", () => {
  it("preserves parent/branch hierarchy and keeps ancestor context through filters", () => {
    const roots = buildTopicTree([
      topic("main", null, ["child"]),
      topic("child", "main"),
      topic("other", null),
    ]);
    expect(roots).toHaveLength(2);
    expect(roots[0].children[0].name).toBe("child");
    expect(countTreeNodes(roots)).toBe(3);

    const filtered = filterTopicTree(roots, {
      ...EMPTY_FILTERS,
      query: "child",
    });
    expect(filtered).toHaveLength(1);
    expect(filtered[0].name).toBe("main");
    expect(filtered[0].children[0].name).toBe("child");
  });

  it("attaches family rollup status onto roots so active anchors reflect running children", () => {
    const root = topic("discuss-anchor", null, ["discuss-anchor.b1"]);
    const runningChild: TopicSummary = {
      ...topic("discuss-anchor.b1", "discuss-anchor"),
      status: "running",
      updatedAt: "2026-12-24T11:41:00.000Z",
    };
    const roots = buildTopicTree([root, runningChild]);
    expect(roots).toHaveLength(1);
    expect(roots[0].rollup?.effectiveStatus).toBe("running");
    expect(roots[0].rollup?.counts.running).toBe(1);
    expect(roots[0].rollup?.latestUpdatedAt).toBe("2026-12-24T11:41:00.000Z");
  });
});

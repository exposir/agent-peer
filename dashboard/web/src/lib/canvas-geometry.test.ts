import { describe, expect, it } from "vitest";

import { makeTopic } from "../test/fixtures";
import {
  bezierEdgePath,
  compareStableChildren,
  computeFitViewport,
  edgeToneForTopic,
  isActiveFamilyStatus,
  stableCreatedMs,
  synthesizeHostFamily,
} from "./canvas-geometry";

describe("canvas-geometry", () => {
  it("synthesizes host and ensemble families with accurate status precedence and usage rollup", () => {
    const w1 = makeTopic("codex-20261224-100000", "idle", {
      updatedAt: "2026-12-24T10:05:00.000Z",
      usage: {
        turns: 2,
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 200,
        cacheWriteTokens: 0,
        totalTokens: 1500,
        costUsd: 0.12,
        durationMs: 4000,
      },
    });
    const w2 = makeTopic("claude-20261224-100100", "running", {
      updatedAt: "2026-12-24T10:08:00.000Z",
      usage: {
        turns: 1,
        inputTokens: 400,
        outputTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 600,
        costUsd: 0.08,
        durationMs: 2000,
      },
    });

    const host = synthesizeHostFamily(
      {
        key: "agy-sess1",
        hostAgent: "agy",
        label: "主 Agent · agy",
        shortLabel: "agy",
        repoLabel: "agent-peer",
      },
      [w2, w1],
    );

    expect(host.isSyntheticHost).toBe(true);
    expect(host.root.displayTitle).toBe("主 Agent · agy · agent-peer");
    expect(host.root.displaySummary).toBe("主会话并发派发 2 路子 peer");
    expect(host.rollup.effectiveStatus).toBe("running");
    expect(host.primaryTopicName).toBe(w2.name);
    expect(host.rollup.usage?.totalTokens).toBe(2100);
    expect(host.rollup.usage?.costUsd).toBe(0.2);

    const ensemble = synthesizeHostFamily(
      {
        key: "ensemble-run1",
        hostAgent: "ensemble",
        label: "Ensemble · run1",
        shortLabel: "ensemble",
        repoLabel: null,
      },
      [makeTopic("w-fail", "failed")],
    );
    expect(ensemble.root.displaySummary).toBe("同 worktree 运行 1 路队员");
    expect(ensemble.rollup.effectiveStatus).toBe("failed");
  });

  it("sorts branch children deterministically by numeric .bN sequence before timestamps", () => {
    const b10 = makeTopic("root.b10", "idle", { created: "2026-12-24T09:00:00Z" });
    const b2 = makeTopic("root.b2", "idle", { created: "2026-12-24T11:00:00Z" });
    const ordered = [b10, b2].sort(compareStableChildren);
    expect(ordered.map((t) => t.name)).toEqual(["root.b2", "root.b10"]);

    const fromNameTs = makeTopic("claude-20261224-153000", "idle", { created: null });
    expect(Number.isFinite(stableCreatedMs(fromNameTs))).toBe(true);

    // Child branches never inherit the parent timestamp embedded in their name.
    const childFromName = makeTopic("claude-20261224-153000.b1-new", "running", {
      parent: "claude-20261224-153000",
      created: null,
      updatedAt: "2026-12-25T08:00:00Z",
    });
    expect(stableCreatedMs(childFromName)).toBe(
      Date.parse("2026-12-25T08:00:00Z"),
    );

    // Missing both created and updatedAt still sorts as the newest branch.
    const childNoTimes = makeTopic("claude-20261224-153000.b2-undated", "running", {
      parent: "claude-20261224-153000",
      created: null,
      updatedAt: null,
    });
    expect(stableCreatedMs(childNoTimes)).toBe(Number.POSITIVE_INFINITY);

    // Root topics keep the legacy name-timestamp fallback when created is absent.
    const rootNoCreated = makeTopic("claude-20261224-153000", "idle", {
      created: null,
      updatedAt: "2026-12-25T08:00:00Z",
    });
    expect(stableCreatedMs(rootNoCreated)).toBe(
      new Date(2026, 11, 24, 15, 30, 0).getTime(),
    );
  });

  it("maps edge tones across timeout, quota, interrupted, error, queue_resources, and timeout_tracking", () => {
    expect(isActiveFamilyStatus("running")).toBe(true);
    expect(isActiveFamilyStatus("merged")).toBe(false);

    expect(edgeToneForTopic(makeTopic("t-dl", "deadlock"))).toEqual({
      tone: "red",
      animated: true,
    });
    expect(
      edgeToneForTopic(makeTopic("t-to", "failed", { failureReason: "timeout" })),
    ).toEqual({ tone: "amber", animated: false });
    expect(
      edgeToneForTopic(makeTopic("t-qt", "failed", { failureReason: "quota" })),
    ).toEqual({ tone: "amber", animated: false });
    expect(
      edgeToneForTopic(makeTopic("t-int", "failed", { failureReason: "interrupted" })),
    ).toEqual({ tone: "neutral", animated: false });
    expect(
      edgeToneForTopic(makeTopic("t-err", "failed", { failureReason: "error" })),
    ).toEqual({ tone: "red", animated: false });

    const queued = makeTopic("t-q", "running");
    queued.running!.phase = "queue_resources";
    expect(edgeToneForTopic(queued)).toEqual({ tone: "blue", animated: true });

    const tracking = makeTopic("t-tr", "running");
    tracking.running!.phase = "timeout_tracking";
    expect(edgeToneForTopic(tracking)).toEqual({ tone: "amber", animated: true });
  });

  it("computes clamped fit viewports and horizontal bezier paths", () => {
    const fit = computeFitViewport(
      { minX: 0, minY: 0, maxX: 1000, maxY: 500, width: 1000, height: 500 },
      1200,
      800,
    );
    expect(fit.scale).toBeGreaterThan(0.2);
    expect(fit.scale).toBeLessThanOrEqual(1.08);

    const path = bezierEdgePath(
      { x: 10, y: 20, width: 100, height: 60 },
      { x: 210, y: 80, width: 120, height: 60 },
    );
    expect(path).toMatch(/^M 110 50 C /);
    expect(path).toMatch(/ 210 110$/);
  });
});

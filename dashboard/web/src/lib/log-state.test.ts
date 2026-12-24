import { describe, expect, it } from "vitest";

import { applyOverviewPatch } from "../hooks/use-overview-stream";
import { makeTopic } from "../test/fixtures";
import type { Overview } from "../types";
import {
  applyAppend,
  applySnapshot,
  createLogState,
  MAX_LIVE_EVENTS,
  MAX_RAW_TEXT_CHARS,
  resetLogState,
} from "./log-state";

describe("SSE byte cursor reducer", () => {
  it("applies snapshots and deduplicates append events by sequence", () => {
    const file = "002-codex.log";
    let state = applySnapshot(createLogState(file), {
      file,
      offset: 120,
      events: [
        { seq: 1, kind: "text", title: "a" },
        { seq: 2, kind: "thinking", title: "b" },
      ],
      rawTail: "a\nb\n",
    });
    state = applyAppend(state, {
      file,
      fromOffset: 120,
      nextOffset: 180,
      events: [
        { seq: 2, kind: "thinking", title: "b" },
        { seq: 3, kind: "tool", title: "c" },
      ],
      rawChunk: "c\n",
    });

    expect(state.offset).toBe(180);
    expect(state.events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(state.rawText).toContain("c");
  });

  it("flags a cursor gap and rebuilds after reset/snapshot", () => {
    const initial = applySnapshot(createLogState("001-codex.log"), {
      file: "001-codex.log",
      offset: 50,
      events: [{ seq: 1, kind: "raw", title: "first" }],
    });
    const gap = applyAppend(initial, {
      file: "001-codex.log",
      fromOffset: 80,
      nextOffset: 100,
      events: [{ seq: 2, kind: "raw", title: "tail" }],
    });
    expect(gap.sequenceGap).toBe(true);
    expect(gap.offset).toBe(50);

    const reset = resetLogState(gap, { file: "001-codex.log" });
    expect(reset.offset).toBe(0);
    expect(reset.awaitingSnapshot).toBe(true);
    const rebuilt = applySnapshot(reset, {
      file: "001-codex.log",
      offset: 10,
      events: [{ seq: 3, kind: "text", title: "new" }],
    });
    expect(rebuilt.awaitingSnapshot).toBe(false);
    expect(rebuilt.events).toHaveLength(1);
  });

  it("bounds rawText and events in O(K) incremental appends and preserves identity in applyOverviewPatch", () => {
    let state = applySnapshot(createLogState("001-claude.log"), {
      file: "001-claude.log",
      offset: 100,
      events: Array.from({ length: MAX_LIVE_EVENTS }, (_, idx) => ({
        seq: idx + 1,
        kind: "text",
        title: `e-${idx + 1}`,
      })),
      rawTail: "x".repeat(MAX_RAW_TEXT_CHARS),
    });

    state = applyAppend(state, {
      file: "001-claude.log",
      fromOffset: 100,
      nextOffset: 200,
      events: [
        { seq: MAX_LIVE_EVENTS, kind: "text", title: "dup" },
        { seq: MAX_LIVE_EVENTS + 1, kind: "tool", title: "fresh" },
      ],
      rawChunk: "y".repeat(500),
    });

    expect(state.events).toHaveLength(MAX_LIVE_EVENTS);
    expect(state.events.at(-1)?.seq).toBe(MAX_LIVE_EVENTS + 1);
    expect(state.rawText.length).toBe(MAX_RAW_TEXT_CHARS);
    expect(state.rawText.endsWith("y".repeat(500))).toBe(true);

    const tA = makeTopic("topic-a", "idle", { updatedAt: "2026-12-24T10:00:00Z" });
    const tB = makeTopic("topic-b", "running", { updatedAt: "2026-12-24T09:00:00Z" });
    const base: Overview = {
      generatedAt: "2026-12-24T10:00:00Z",
      revision: 1,
      peerHome: "/tmp/peer",
      concurrency: { running: 1, limit: 10 },
      config: {},
      stats: {
        totalTopics: 2,
        running: 1,
        stalled: 0,
        deadlocks: 0,
        unmergedBranches: 0,
        quotaFallbacks: 0,
        byAgent: { claude: 2 },
      },
      locks: [],
      scopes: [],
      topics: [tA, tB],
    };

    const updatedB = { ...tB, turns: 2, updatedAt: "2026-12-24T11:00:00Z" };
    const next = applyOverviewPatch(base, {
      generatedAt: "2026-12-24T11:00:00Z",
      revision: 2,
      baseRevision: 1,
      concurrency: base.concurrency,
      config: base.config,
      stats: base.stats,
      locks: base.locks,
      scopes: base.scopes,
      upserts: [updatedB],
      removed: [],
    });

    expect(next.revision).toBe(2);
    expect(next.topics[0]).toBe(updatedB);
    // Untouched topic keeps strict object reference identity (`===`)!
    expect(next.topics[1]).toBe(tA);
  });
});

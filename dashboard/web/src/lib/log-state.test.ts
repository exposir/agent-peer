import { describe, expect, it } from "vitest";

import {
  applyAppend,
  applySnapshot,
  createLogState,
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
});

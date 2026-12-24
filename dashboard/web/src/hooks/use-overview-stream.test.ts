import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as api from "../lib/api";
import { makeOverview, makeTopic } from "../test/fixtures";
import type { RawEvent } from "../types";
import { useLatestEvents } from "./use-latest-events";
import { applyOverviewPatch } from "./use-overview-stream";

describe("applyOverviewPatch & useLatestEvents", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("preserves untouched topic & metadata references across delta patches while ordering upserts and removals", () => {
    const untouched = makeTopic("t-keep", "idle", {
      updatedAt: "2026-12-24T10:00:00.000Z",
    });
    const toUpdate = makeTopic("t-mut", "running", {
      updatedAt: "2026-12-24T09:00:00.000Z",
    });
    const toRemove = makeTopic("t-del", "failed", {
      updatedAt: "2026-12-24T08:00:00.000Z",
    });
    const initial = makeOverview([untouched, toUpdate, toRemove]);
    initial.scopes = [{ scope: "s1", lastAgent: "claude", current: { claude: "t-keep" } }];

    const updatedMut = makeTopic("t-mut", "merged", {
      updatedAt: "2026-12-24T11:00:00.000Z",
    });
    const added = makeTopic("t-new", "running", {
      updatedAt: "2026-12-24T10:30:00.000Z",
    });

    const next = applyOverviewPatch(initial, {
      generatedAt: "2026-12-24T11:00:01.000Z",
      revision: 5,
      baseRevision: 4,
      upserts: [updatedMut, added],
      removed: ["t-del"],
    });

    expect(next.revision).toBe(5);
    expect(next.topics.map((t) => t.name)).toEqual(["t-mut", "t-new", "t-keep"]);
    // Untouched topic keeps exact reference identity (`===`) for React.memo!
    expect(next.topics[2]).toBe(untouched);
    // Omitted scopes/config/locks preserve exact previous references!
    expect(next.scopes).toBe(initial.scopes);
    expect(next.config).toBe(initial.config);
    expect(next.locks).toBe(initial.locks);
  });

  it("uses zero-HTTP inline latestEvent fast path and only fetches when latestEvent is omitted", async () => {
    const fetchSpy = vi.spyOn(api, "fetchLatestEvent").mockResolvedValue({
      topic: "t-legacy",
      file: "002-codex.log",
      offset: 100,
      bytes: 100,
      truncated: false,
      events: [
        {
          seq: 1,
          kind: "tool",
          title: "fetched fallback tool",
          detail: "",
        },
      ],
      rawTail: "",
    });

    const inlineEvent: RawEvent = {
      seq: 9,
      kind: "thinking",
      title: "inline zero-http event",
      detail: "",
    };
    const fastTopic = makeTopic("t-fast", "running", { latestEvent: inlineEvent });

    const { result, rerender } = renderHook(
      ({ list }) => useLatestEvents(list),
      { initialProps: { list: [fastTopic] } },
    );

    expect(result.current["t-fast"]).toEqual(inlineEvent);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Legacy topic without inline `latestEvent` triggers fallback fetch once
    const legacyTopic = makeTopic("t-legacy", "running");
    delete legacyTopic.latestEvent;
    rerender({ list: [fastTopic, legacyTopic] });

    await waitFor(() => {
      expect(result.current["t-legacy"]?.title).toBe("fetched fallback tool");
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(result.current["t-fast"]).toEqual(inlineEvent);
  });
});

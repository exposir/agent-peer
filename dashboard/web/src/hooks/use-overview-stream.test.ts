import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as api from "../lib/api";
import { useToastStore } from "../store/use-toast-store";
import { makeOverview, makeTopic } from "../test/fixtures";
import type { Overview, RawEvent } from "../types";
import { useLatestEvents } from "./use-latest-events";
import { applyOverviewPatch, useOverviewStream } from "./use-overview-stream";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  url: string;
  listeners = new Map<string, Set<(event: MessageEvent) => void>>();
  closed = false;

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: (event: MessageEvent) => void) {
    const set = this.listeners.get(type) || new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  close() {
    this.closed = true;
  }

  emit(type: string, data: unknown, lastEventId = "") {
    const event = {
      type,
      data: JSON.stringify(data),
      lastEventId,
    } as MessageEvent;
    for (const listener of [...(this.listeners.get(type) || [])]) {
      listener(event);
    }
  }
}

function stubEventSource() {
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  return () => FakeEventSource.instances.at(-1)!;
}

describe("applyOverviewPatch & useLatestEvents", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    useToastStore.setState({ toasts: [] });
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

  it("keeps unchanged topic events and the map reference stable across new topic objects", () => {
    const event: RawEvent = {
      seq: 1,
      kind: "thinking",
      title: "stable event",
      detail: "same body",
    };
    const topicA = makeTopic("t-stable", "running", { latestEvent: event });
    const { result, rerender } = renderHook(
      ({ list }) => useLatestEvents(list),
      { initialProps: { list: [topicA] } },
    );
    const firstMap = result.current;
    const firstEvent = result.current["t-stable"];
    expect(firstEvent).toBe(event);

    // New topic object carrying a structurally identical fresh event object
    const topicAFresh = makeTopic("t-stable", "running", {
      latestEvent: { ...event },
    });
    rerender({ list: [topicAFresh] });
    expect(result.current).toBe(firstMap);
    expect(result.current["t-stable"]).toBe(firstEvent);

    // Real content change produces a new event and new map reference
    const changed = { ...event, title: "changed event" };
    rerender({
      list: [makeTopic("t-stable", "running", { latestEvent: changed })],
    });
    expect(result.current).not.toBe(firstMap);
    expect(result.current["t-stable"]).toBe(changed);
  });
});

describe("useOverviewStream bootId resume & ops-error", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    useToastStore.setState({ toasts: [] });
  });

  it("resets the revision guard when bootId changes so restarted servers are not frozen out", () => {
    const sourceRef = stubEventSource();
    const { result } = renderHook(() => useOverviewStream());
    const source = sourceRef();
    expect(source.url).toBe("/api/events?mode=patch");

    const base: Overview = {
      ...makeOverview([]),
      bootId: "boot-a",
      revision: 50,
      generatedAt: "2026-12-24T10:00:00.000Z",
    };
    act(() => {
      source.emit("overview", base, "boot-a:50");
    });
    expect(result.current.overview?.revision).toBe(50);

    // Same bootId lower revision is still rejected
    act(() => {
      source.emit(
        "overview",
        { ...base, revision: 10, generatedAt: "2026-12-24T10:00:01.000Z" },
        "boot-a:10",
      );
    });
    expect(result.current.overview?.revision).toBe(50);

    // New server bootId resets revisionRef to 0 and accepts revision 1
    const reboot: Overview = {
      ...base,
      bootId: "boot-b",
      revision: 1,
      generatedAt: "2026-12-24T10:00:05.000Z",
    };
    act(() => {
      source.emit("overview", reboot, "boot-b:1");
    });
    expect(result.current.overview?.bootId).toBe("boot-b");
    expect(result.current.overview?.revision).toBe(1);

    // Delta patches from the new boot apply cleanly
    act(() => {
      source.emit(
        "patch",
        {
          generatedAt: "2026-12-24T10:00:06.000Z",
          revision: 2,
          baseRevision: 1,
          bootId: "boot-b",
          upserts: [makeTopic("after-reboot", "running")],
          removed: [],
        },
        "boot-b:2",
      );
    });
    expect(result.current.overview?.revision).toBe(2);
    expect(result.current.overview?.topics.map((topic) => topic.name)).toEqual([
      "after-reboot",
    ]);
  });

  it("resets revisionRef on manual refresh so lower revisions from full fetch are accepted", async () => {
    stubEventSource();
    const fetchSpy = vi.spyOn(api, "fetchOverview").mockResolvedValue({
      ...makeOverview([]),
      bootId: "boot-a",
      revision: 3,
      generatedAt: "2026-12-24T10:00:10.000Z",
    });
    const { result } = renderHook(() => useOverviewStream());
    const source = FakeEventSource.instances.at(-1)!;
    act(() => {
      source.emit(
        "overview",
        {
          ...makeOverview([]),
          bootId: "boot-a",
          revision: 42,
          generatedAt: "2026-12-24T10:00:00.000Z",
        },
        "boot-a:42",
      );
    });
    expect(result.current.overview?.revision).toBe(42);

    await act(async () => {
      await result.current.refresh();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(result.current.overview?.revision).toBe(3);
  });

  it("refreshes when a patch reports a different bootId or mismatched baseRevision", async () => {
    stubEventSource();
    const fetchSpy = vi.spyOn(api, "fetchOverview").mockResolvedValue({
      ...makeOverview([]),
      bootId: "boot-b",
      revision: 1,
      generatedAt: "2026-12-24T10:00:20.000Z",
    });
    const { result } = renderHook(() => useOverviewStream());
    const source = FakeEventSource.instances.at(-1)!;
    act(() => {
      source.emit(
        "overview",
        {
          ...makeOverview([]),
          bootId: "boot-a",
          revision: 10,
          generatedAt: "2026-12-24T10:00:00.000Z",
        },
        "boot-a:10",
      );
    });
    act(() => {
      source.emit(
        "patch",
        {
          generatedAt: "2026-12-24T10:00:21.000Z",
          revision: 2,
          baseRevision: 1,
          bootId: "boot-b",
          upserts: [],
          removed: [],
        },
        "boot-b:2",
      );
    });
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(result.current.overview?.bootId).toBe("boot-b");
    });
    expect(result.current.overview?.revision).toBe(1);
  });

  it("renders ops-error SSE frames as dismissible error toasts", () => {
    vi.useFakeTimers();
    try {
      stubEventSource();
      renderHook(() => useOverviewStream());
      const source = FakeEventSource.instances.at(-1)!;
      act(() => {
        source.emit("ops-error", {
          topic: "topic-boom",
          code: 2,
          message: "peer ask 异步失败",
        });
      });
      const toasts = useToastStore.getState().toasts;
      expect(toasts).toHaveLength(1);
      expect(toasts[0].tone).toBe("error");
      expect(toasts[0].message).toContain("topic-boom");
      expect(toasts[0].message).toContain("peer ask 异步失败");

      act(() => {
        useToastStore.getState().dismiss(toasts[0].id);
      });
      expect(useToastStore.getState().toasts).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forces a fresh overview on manual refresh, reconnect recovery, and visibilitychange resync", async () => {
    const sourceRef = stubEventSource();
    const fetchSpy = vi.spyOn(api, "fetchOverview").mockResolvedValue({
      ...makeOverview([]),
      bootId: "boot-a",
      revision: 4,
      generatedAt: "2026-12-24T10:00:30.000Z",
    });
    const { result } = renderHook(() => useOverviewStream());
    const source = sourceRef();

    await act(async () => {
      await result.current.refresh({ force: true });
    });
    expect(fetchSpy).toHaveBeenLastCalledWith(expect.any(AbortSignal), {
      force: true,
    });

    fetchSpy.mockClear();
    act(() => {
      source.emit("error", {});
    });
    expect(result.current.connection).toBe("reconnecting");
    await act(async () => {
      source.emit("open", {});
    });
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
    expect(fetchSpy).toHaveBeenLastCalledWith(expect.any(AbortSignal), {
      force: true,
    });

    fetchSpy.mockClear();
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
    expect(fetchSpy).toHaveBeenLastCalledWith(expect.any(AbortSignal), {
      force: true,
    });
  });

  it("forces a fresh overview only when visibility transitions from hidden to visible and applies the state", async () => {
    const sourceRef = stubEventSource();
    let visibility: DocumentVisibilityState = "hidden";
    const originalVisibility = Object.getOwnPropertyDescriptor(
      document,
      "visibilityState",
    );
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
    try {
      const resumedTopic = makeTopic("t-resumed", "running", {
        updatedAt: "2026-12-24T10:05:00.000Z",
      });
      const refreshed = {
        ...makeOverview([resumedTopic]),
        bootId: "boot-a",
        revision: 9,
        generatedAt: "2026-12-24T10:05:01.000Z",
        concurrency: { running: 1, limit: 10 },
      };
      refreshed.stats = { ...refreshed.stats, running: 1 };
      const fetchSpy = vi
        .spyOn(api, "fetchOverview")
        .mockResolvedValue(refreshed);

      const { result } = renderHook(() => useOverviewStream());
      const source = sourceRef();
      const initialTopic = makeTopic("t-old", "failed", {
        updatedAt: "2026-12-24T10:00:00.000Z",
      });
      const initial = {
        ...makeOverview([initialTopic]),
        bootId: "boot-a",
        revision: 3,
        generatedAt: "2026-12-24T10:00:00.000Z",
        concurrency: { running: 0, limit: 10 },
      };
      act(() => {
        source.emit("overview", initial, "boot-a:3");
      });
      expect(result.current.overview?.concurrency.running).toBe(0);

      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(fetchSpy).not.toHaveBeenCalled();

      visibility = "visible";
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await waitFor(() => {
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      });
      expect(fetchSpy).toHaveBeenLastCalledWith(expect.any(AbortSignal), {
        force: true,
      });
      await waitFor(() => {
        expect(result.current.overview?.revision).toBe(9);
      });
      expect(result.current.overview?.topics[0]).toMatchObject({
        name: "t-resumed",
        status: "running",
      });
      expect(result.current.overview?.concurrency.running).toBe(1);
      expect(result.current.overview?.stats.running).toBe(1);
      expect(result.current.connection).toBe("live");
    } finally {
      if (originalVisibility) {
        Object.defineProperty(document, "visibilityState", originalVisibility);
      } else {
        delete (document as unknown as { visibilityState?: DocumentVisibilityState })
          .visibilityState;
      }
    }
  });

  it("does not let an SSE patch abort an in-flight force refresh with a non-force refresh", async () => {
    const sourceRef = stubEventSource();
    const signals: AbortSignal[] = [];
    let resolveForce!: (value: Overview) => void;
    const fetchSpy = vi
      .spyOn(api, "fetchOverview")
      .mockImplementation((signal, options) => {
        if (signal) signals.push(signal);
        if (options?.force) {
          return new Promise<Overview>((resolve) => {
            resolveForce = resolve;
          });
        }
        return Promise.resolve(makeOverview([]));
      });
    const { result } = renderHook(() => useOverviewStream());
    const source = sourceRef();
    const initial: Overview = {
      ...makeOverview([]),
      bootId: "boot-force",
      revision: 10,
      generatedAt: "2026-12-24T10:00:00.000Z",
    };
    act(() => {
      source.emit("overview", initial, "boot-force:10");
    });

    let pending: Promise<void>;
    act(() => {
      pending = result.current.refresh({ force: true });
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(signals[0].aborted).toBe(false);

    // A mismatched patch arrives while the force fetch is still in flight.
    act(() => {
      source.emit(
        "patch",
        {
          generatedAt: "2026-12-24T10:00:01.000Z",
          revision: 11,
          baseRevision: 10,
          bootId: "boot-force",
          upserts: [],
          removed: [],
        },
        "boot-force:11",
      );
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(signals[0].aborted).toBe(false);

    const forcedOverview: Overview = {
      ...makeOverview([makeTopic("t-force", "idle")]),
      bootId: "boot-force",
      revision: 12,
      generatedAt: "2026-12-24T10:00:02.000Z",
    };
    await act(async () => {
      resolveForce(forcedOverview);
      await pending!;
    });
    expect(result.current.overview?.revision).toBe(12);
    expect(result.current.overview?.topics.map((topic) => topic.name)).toEqual([
      "t-force",
    ]);
  });

  it("applies an SSE patch that flips a failed topic to running and updates Running counters", () => {
    const sourceRef = stubEventSource();
    const fetchSpy = vi
      .spyOn(api, "fetchOverview")
      .mockResolvedValue(makeOverview([]));
    const { result } = renderHook(() => useOverviewStream());
    const source = sourceRef();
    const failedTopic = makeTopic("t-flip", "failed", {
      updatedAt: "2026-12-24T10:00:00.000Z",
    });
    const base = {
      ...makeOverview([failedTopic]),
      bootId: "boot-patch",
      revision: 7,
      generatedAt: "2026-12-24T10:00:00.000Z",
      concurrency: { running: 0, limit: 10 },
    };
    base.stats = { ...base.stats, running: 0 };
    act(() => {
      source.emit("overview", base, "boot-patch:7");
    });
    expect(result.current.overview?.topics[0].status).toBe("failed");
    expect(result.current.overview?.concurrency.running).toBe(0);

    const runningTopic = makeTopic("t-flip", "running", {
      updatedAt: "2026-12-24T10:06:00.000Z",
    });
    act(() => {
      source.emit(
        "patch",
        {
          generatedAt: "2026-12-24T10:06:01.000Z",
          revision: 8,
          baseRevision: 7,
          bootId: "boot-patch",
          concurrency: { running: 1, limit: 10 },
          stats: { ...base.stats, running: 1 },
          upserts: [runningTopic],
          removed: [],
        },
        "boot-patch:8",
      );
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.current.overview?.revision).toBe(8);
    expect(result.current.overview?.topics).toHaveLength(1);
    expect(result.current.overview?.topics[0]).toMatchObject({
      name: "t-flip",
      status: "running",
    });
    expect(result.current.overview?.topics[0].running).not.toBeNull();
    expect(result.current.overview?.concurrency.running).toBe(1);
    expect(result.current.overview?.stats.running).toBe(1);
    expect(result.current.connection).toBe("live");
  });
});

import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as api from "../lib/api";
import { makeDetail, makeTopic } from "../test/fixtures";
import type { TopicDetail } from "../types";
import { useTopicDetail } from "./use-topic-detail";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("useTopicDetail silent refresh", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps previous detail while silently reloading on the same topic signal change", async () => {
    const topic = makeTopic("t1", "running", { turns: 1 });
    const first = makeDetail(topic, []);
    const second = makeDetail(makeTopic("t1", "running", { turns: 2 }), []);
    const pending = deferred<TopicDetail>();
    const fetchSpy = vi
      .spyOn(api, "fetchTopic")
      .mockResolvedValueOnce(first)
      .mockReturnValueOnce(pending.promise);

    const { result, rerender } = renderHook(
      ({ name, signal }: { name: string; signal: string | null }) =>
        useTopicDetail(name, signal),
      { initialProps: { name: "t1", signal: "running:1:001-codex.log" } },
    );

    await waitFor(() => {
      expect(result.current.detail).toEqual(first);
    });
    expect(result.current.loading).toBe(false);

    // Signal changes for the SAME topic: detail stays visible (no skeleton flash)
    rerender({ name: "t1", signal: "running:2:002-codex.log" });
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
    expect(result.current.detail).toEqual(first);
    expect(result.current.loading).toBe(false);

    pending.resolve(second);
    await waitFor(() => {
      expect(result.current.detail).toEqual(second);
    });
    expect(result.current.loading).toBe(false);
  });

  it("clears detail and shows loading when switching to a different topic", async () => {
    const topicA = makeTopic("t-a", "idle");
    const topicB = makeTopic("t-b", "running");
    const pendingB = deferred<TopicDetail>();
    const fetchSpy = vi
      .spyOn(api, "fetchTopic")
      .mockResolvedValueOnce(makeDetail(topicA))
      .mockReturnValueOnce(pendingB.promise);

    const { result, rerender } = renderHook(
      ({ name }: { name: string }) => useTopicDetail(name, "idle:1:"),
      { initialProps: { name: "t-a" } },
    );
    await waitFor(() => {
      expect(result.current.detail?.topic.name).toBe("t-a");
    });

    rerender({ name: "t-b" });
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
    expect(result.current.detail).toBeNull();
    expect(result.current.loading).toBe(true);

    pendingB.resolve(makeDetail(topicB));
    await waitFor(() => {
      expect(result.current.detail?.topic.name).toBe("t-b");
    });
    expect(result.current.loading).toBe(false);
  });
});

import { useEffect, useMemo, useState } from "react";

import { fetchLatestEvent } from "../lib/api";
import type { RawEvent, TopicSummary } from "../types";

export type LatestEventMap = Record<string, RawEvent | null>;

export function useLatestEvents(topics: TopicSummary[]) {
  const [fallbackEvents, setFallbackEvents] = useState<LatestEventMap>({});

  // Zero-HTTP fast path: PeerStore embeds incremental `latestEvent` directly on active topics.
  const inlineEvents = useMemo(() => {
    const map: LatestEventMap = {};
    for (const topic of topics) {
      if (
        (topic.status === "running" || topic.status === "stalled") &&
        topic.latestEvent !== undefined
      ) {
        map[topic.name] = topic.latestEvent;
      }
    }
    return map;
  }, [topics]);

  // Legacy/mock fallback only for active topics where `latestEvent` was omitted (`undefined`).
  const missingSignature = topics
    .filter(
      (topic) =>
        (topic.status === "running" || topic.status === "stalled") &&
        topic.running?.latestLogFile &&
        topic.latestEvent === undefined,
    )
    .map(
      (topic) =>
        `${topic.name}:${topic.running?.latestLogFile}:${topic.updatedAt || ""}`,
    )
    .join("|");

  useEffect(() => {
    if (!missingSignature) {
      setFallbackEvents((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      return;
    }
    const candidates = topics.filter(
      (topic) =>
        (topic.status === "running" || topic.status === "stalled") &&
        topic.running?.latestLogFile &&
        topic.latestEvent === undefined,
    );
    const controller = new AbortController();
    void Promise.all(
      candidates.slice(0, 24).map(async (topic) => {
        try {
          const payload = await fetchLatestEvent(
            topic.name,
            topic.running!.latestLogFile!,
            controller.signal,
          );
          return [topic.name, payload.events.at(-1) || null] as const;
        } catch (error) {
          if ((error as Error).name === "AbortError") return null;
          return [topic.name, null] as const;
        }
      }),
    ).then((rows) => {
      if (controller.signal.aborted) return;
      setFallbackEvents(Object.fromEntries(rows.filter((row) => row !== null)));
    });
    return () => controller.abort();
  }, [missingSignature]);

  return useMemo(
    () =>
      Object.keys(fallbackEvents).length > 0
        ? { ...fallbackEvents, ...inlineEvents }
        : inlineEvents,
    [fallbackEvents, inlineEvents],
  );
}

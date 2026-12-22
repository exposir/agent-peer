import { useEffect, useState } from "react";

import { fetchLatestEvent } from "../lib/api";
import type { RawEvent, TopicSummary } from "../types";

export type LatestEventMap = Record<string, RawEvent | null>;

export function useLatestEvents(topics: TopicSummary[]) {
  const [events, setEvents] = useState<LatestEventMap>({});
  const signature = topics
    .filter(
      (topic) =>
        (topic.status === "running" || topic.status === "stalled") &&
        topic.running?.latestLogFile,
    )
    .map(
      (topic) =>
        `${topic.name}:${topic.running?.latestLogFile}:${topic.updatedAt || ""}`,
    )
    .join("|");

  useEffect(() => {
    const candidates = topics.filter(
      (topic) =>
        (topic.status === "running" || topic.status === "stalled") &&
        topic.running?.latestLogFile,
    );
    if (!candidates.length) {
      setEvents({});
      return;
    }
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
      setEvents(Object.fromEntries(rows.filter((row) => row !== null)));
    });
    return () => controller.abort();
  }, [signature]);

  return events;
}

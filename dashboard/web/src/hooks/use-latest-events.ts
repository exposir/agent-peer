// [INPUT]: 依赖 react、../lib/api 的 fetchLatestEvent 与 ../types 的 TopicSummary/RawEvent
// [OUTPUT]: 导出 useLatestEvents 与 LatestEventMap，优先直取内联尾事件并在内容未变时复用旧对象与 Map 引用以护住 TopicCard memo
// [POS]: dashboard/web/src/hooks 的活跃卡片实时动作提取钩子，实现稳态零额外网络请求
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { useEffect, useMemo, useRef, useState } from "react";

import { fetchLatestEvent } from "../lib/api";
import type { RawEvent, TopicSummary } from "../types";

export type LatestEventMap = Record<string, RawEvent | null>;

function sameRawEvent(
  left: RawEvent | null | undefined,
  right: RawEvent | null | undefined,
) {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.kind === right.kind &&
    left.title === right.title &&
    (left.detail ?? "") === (right.detail ?? "") &&
    (left.seq ?? null) === (right.seq ?? null)
  );
}

export function useLatestEvents(topics: TopicSummary[]) {
  const [fallbackEvents, setFallbackEvents] = useState<LatestEventMap>({});
  const inlineMapRef = useRef<LatestEventMap>({});

  // Zero-HTTP fast path: PeerStore embeds incremental `latestEvent` directly on active topics.
  const inlineEvents = useMemo(() => {
    const previous = inlineMapRef.current;
    const entries: Array<[string, RawEvent | null]> = [];
    for (const topic of topics) {
      if (
        (topic.status === "running" || topic.status === "stalled") &&
        topic.latestEvent !== undefined
      ) {
        const candidate = topic.latestEvent ?? null;
        const prevEvent = previous[topic.name];
        const stable = sameRawEvent(prevEvent, candidate)
          ? (prevEvent ?? null)
          : candidate;
        entries.push([topic.name, stable]);
      }
    }
    const previousKeys = Object.keys(previous);
    let unchanged = previousKeys.length === entries.length;
    if (unchanged) {
      for (const [name, event] of entries) {
        if (!(name in previous) || previous[name] !== event) {
          unchanged = false;
          break;
        }
      }
    }
    if (unchanged) return previous;
    const next: LatestEventMap = {};
    for (const [name, event] of entries) {
      next[name] = event;
    }
    inlineMapRef.current = next;
    return next;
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

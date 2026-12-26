// [INPUT]: 依赖 react 状态钩子、../lib/api 的 fetchOverview、../store/use-toast-store 与 ../types 的 Overview/OverviewPatch
// [OUTPUT]: 导出 useOverviewStream 与 applyOverviewPatch，订阅 /api/events?mode=patch 增量概览 SSE 流，按 bootId 重置 revision，支持 force 刷新、重连与 visibilitychange 重同步、在途 force 请求不被 SSE patch 打断并在 ops-error 时弹出可关闭错误提示
// [POS]: dashboard/web/src/hooks 的全局概览实时数据泵，以 2KB 级差量补丁驱动整座看板零轮询刷新
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { useCallback, useEffect, useRef, useState } from "react";

import { fetchOverview } from "../lib/api";
import { errorMessage } from "../lib/utils";
import { useToastStore } from "../store/use-toast-store";
import type { Overview, OverviewPatch, TopicSummary } from "../types";

export type ConnectionState = "connecting" | "live" | "reconnecting";

function compareOverviewTopics(left: TopicSummary, right: TopicSummary): number {
  const byTime =
    new Date(right.updatedAt || 0).getTime() -
    new Date(left.updatedAt || 0).getTime();
  return byTime || left.name.localeCompare(right.name);
}

export function applyOverviewPatch(
  current: Overview,
  patch: OverviewPatch,
): Overview {
  let nextTopics = current.topics;
  const hasRemoved = Array.isArray(patch.removed) && patch.removed.length > 0;
  const hasUpserts = Array.isArray(patch.upserts) && patch.upserts.length > 0;

  if (hasRemoved || hasUpserts) {
    const removedSet = hasRemoved ? new Set(patch.removed) : null;
    const upsertMap = new Map<string, TopicSummary>();
    if (hasUpserts) {
      for (const item of patch.upserts) {
        upsertMap.set(item.name, item);
      }
    }

    const merged: TopicSummary[] = [];
    let orderMayChange = false;
    for (let i = 0; i < current.topics.length; i += 1) {
      const existing = current.topics[i];
      if (removedSet?.has(existing.name)) {
        continue;
      }
      const replacement = upsertMap.get(existing.name);
      if (replacement) {
        if (replacement.updatedAt !== existing.updatedAt) {
          orderMayChange = true;
        }
        merged.push(replacement);
        upsertMap.delete(existing.name);
      } else {
        // Keep exact object identity (`===`) for all untouched topics!
        merged.push(existing);
      }
    }
    if (upsertMap.size > 0) {
      orderMayChange = true;
      for (const added of upsertMap.values()) {
        merged.push(added);
      }
    }
    if (orderMayChange) {
      merged.sort(compareOverviewTopics);
    }
    nextTopics = merged;
  }

  return {
    generatedAt: patch.generatedAt,
    revision: patch.revision,
    bootId: patch.bootId ?? current.bootId,
    peerHome: current.peerHome,
    concurrency: patch.concurrency ?? current.concurrency,
    config: patch.config ?? current.config,
    stats: patch.stats ?? current.stats,
    locks: patch.locks ?? current.locks,
    scopes: patch.scopes ?? current.scopes,
    topics: nextTopics,
  };
}

export function useOverviewStream() {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [connection, setConnection] = useState<ConnectionState>("connecting");
  const [error, setError] = useState<string | null>(null);
  const overviewRef = useRef<Overview | null>(null);
  const revisionRef = useRef<number | null>(null);
  const bootIdRef = useRef<string | null>(null);
  const timestampRef = useRef(Number.NEGATIVE_INFINITY);
  const lastEventIdRef = useRef<string | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef<{
    controller: AbortController;
    force: boolean;
    maxDroppedRevision: number;
  } | null>(null);
  const reconnectingRef = useRef(false);
  const lastVisibilityResyncRef = useRef(0);

  const acceptOverview = useCallback((value: Overview) => {
    const incomingBootId =
      typeof value?.bootId === "string" && value.bootId ? value.bootId : null;
    if (incomingBootId && incomingBootId !== bootIdRef.current) {
      revisionRef.current = 0;
      timestampRef.current = Number.NEGATIVE_INFINITY;
      bootIdRef.current = incomingBootId;
    }
    const timestamp = Date.parse(value?.generatedAt || "");
    if (
      typeof value?.revision === "number" &&
      revisionRef.current !== null &&
      value.revision < revisionRef.current
    ) {
      return;
    }
    if (
      typeof value?.revision !== "number" &&
      Number.isFinite(timestamp) &&
      timestamp < timestampRef.current
    ) {
      return;
    }
    timestampRef.current = Number.isFinite(timestamp)
      ? timestamp
      : Number.NEGATIVE_INFINITY;
    revisionRef.current =
      typeof value?.revision === "number" ? value.revision : null;
    overviewRef.current = value;
    setOverview(value);
    setError(null);
  }, []);

  const refresh = useCallback(
    async (options: { force?: boolean } = {}) => {
      const force = Boolean(options.force);
      const inFlight = inFlightRef.current;
      if (inFlight && inFlight.force && !force) return;
      inFlight?.controller.abort();
      const controller = new AbortController();
      const tracker = { controller, force, maxDroppedRevision: 0 };
      inFlightRef.current = tracker;
      controllerRef.current = controller;
      revisionRef.current = 0;
      try {
        lastEventIdRef.current = null;
        const fetched = await fetchOverview(controller.signal, { force });
        acceptOverview(fetched);
        if (
          tracker.maxDroppedRevision > 0 &&
          typeof fetched.revision === "number" &&
          fetched.revision < tracker.maxDroppedRevision
        ) {
          if (inFlightRef.current?.controller === controller) {
            inFlightRef.current = null;
          }
          void refresh({ force: false });
        }
      } catch (fetchError) {
        if ((fetchError as Error).name === "AbortError") return;
        setError(errorMessage(fetchError));
      } finally {
        if (inFlightRef.current?.controller === controller) {
          inFlightRef.current = null;
        }
      }
    },
    [acceptOverview],
  );

  useEffect(() => {
    // `/api/events?mode=patch` immediately streams `event: overview` on open,
    // followed by sub-kilobyte `event: patch` deltas (avoiding duplicate 700KB fetch on boot).
    const source = new EventSource("/api/events?mode=patch");
    const onOpen = () => {
      setConnection("live");
      if (reconnectingRef.current) {
        reconnectingRef.current = false;
        void refresh({ force: true });
      }
    };
    const onError = () => {
      reconnectingRef.current = true;
      setConnection("reconnecting");
      if (!overviewRef.current) {
        void refresh();
      }
    };
    const onVisibilityChange = () => {
      if (
        typeof document === "undefined" ||
        document.visibilityState !== "visible"
      ) {
        return;
      }
      const now = Date.now();
      if (now - lastVisibilityResyncRef.current < 1000) return;
      lastVisibilityResyncRef.current = now;
      reconnectingRef.current = false;
      void refresh({ force: true });
    };
    const onOverview = (event: MessageEvent) => {
      try {
        if (event.lastEventId && event.lastEventId === lastEventIdRef.current) {
          setConnection("live");
          return;
        }
        if (event.lastEventId) lastEventIdRef.current = event.lastEventId;
        acceptOverview(JSON.parse(event.data) as Overview);
        setConnection("live");
      } catch (parseError) {
        setError(errorMessage(parseError));
      }
    };
    const onPatch = (event: MessageEvent) => {
      try {
        if (event.lastEventId && event.lastEventId === lastEventIdRef.current) {
          setConnection("live");
          return;
        }
        const patch = JSON.parse(event.data) as OverviewPatch;
        if (inFlightRef.current?.force) {
          if (typeof patch.revision === "number") {
            inFlightRef.current.maxDroppedRevision = Math.max(
              inFlightRef.current.maxDroppedRevision,
              patch.revision,
            );
          }
          return;
        }
        if (event.lastEventId) lastEventIdRef.current = event.lastEventId;
        const incomingBootId =
          typeof patch.bootId === "string" && patch.bootId ? patch.bootId : null;
        if (
          incomingBootId &&
          bootIdRef.current !== null &&
          incomingBootId !== bootIdRef.current
        ) {
          void refresh();
          return;
        }
        if (incomingBootId) bootIdRef.current = incomingBootId;
        const current = overviewRef.current;
        if (
          !current ||
          (revisionRef.current !== null &&
            patch.baseRevision !== revisionRef.current)
        ) {
          void refresh();
          return;
        }
        acceptOverview(applyOverviewPatch(current, patch));
        setConnection("live");
      } catch (parseError) {
        setError(errorMessage(parseError));
      }
    };
    const onOpsError = (event: MessageEvent) => {
      try {
        const payload = JSON.parse(event.data) as {
          topic?: string;
          code?: number | null;
          message?: string;
        };
        const topic = payload?.topic ? String(payload.topic) : "";
        const detail = payload?.message
          ? String(payload.message)
          : "异步执行失败";
        const text = topic
          ? `话题 ${topic} 异步执行失败：${detail}`
          : `异步执行失败：${detail}`;
        useToastStore.getState().notify(text, "error");
      } catch (parseError) {
        setError(errorMessage(parseError));
      }
    };

    source.addEventListener("open", onOpen);
    source.addEventListener("error", onError);
    source.addEventListener("overview", onOverview as EventListener);
    source.addEventListener("patch", onPatch as EventListener);
    source.addEventListener("ops-error", onOpsError as EventListener);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      inFlightRef.current?.controller.abort();
      inFlightRef.current = null;
      controllerRef.current?.abort();
      source.close();
    };
  }, [acceptOverview, refresh]);

  return { overview, connection, error, refresh };
}

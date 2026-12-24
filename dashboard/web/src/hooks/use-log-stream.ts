// [INPUT]: 依赖 react、../lib/api 的 fetchRaw 与 ../lib/log-state 的有界增量日志状态机
// [OUTPUT]: 导出 useLogStream，建立单话题原始日志 SSE 流（snapshot/append/reset）并维护连接健康态
// [POS]: dashboard/web/src/hooks 的 Live 标签实时日志订阅钩子，由 InspectorLiveTab 调用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { useEffect, useState } from "react";

import { fetchRaw } from "../lib/api";
import {
  applyAppend,
  applySnapshot,
  createLogState,
  resetLogState,
  type LogState,
} from "../lib/log-state";
import { errorMessage } from "../lib/utils";

export function useLogStream(
  topic: string | null,
  file: string | null,
  enabled: boolean,
) {
  const [log, setLog] = useState<LogState>(() => createLogState(file || ""));
  const [status, setStatus] = useState<"idle" | "live" | "reconnecting">("idle");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!topic || !file || !enabled) {
      setLog(createLogState(file || ""));
      setStatus("idle");
      setError(null);
      return;
    }
    setLog(createLogState(file));
    setStatus("reconnecting");
    setError(null);
    const controller = new AbortController();
    const query = new URLSearchParams({ file });
    const source = new EventSource(
      `/api/topics/${encodeURIComponent(topic)}/stream?${query}`,
    );
    const safePayload = (event: MessageEvent) => {
      try {
        return JSON.parse(event.data);
      } catch (parseError) {
        setError(errorMessage(parseError));
        return null;
      }
    };
    const snapshot = (event: MessageEvent) => {
      const payload = safePayload(event);
      if (payload) {
        setLog((current) =>
          applySnapshot(current, payload as Partial<LogState>),
        );
      }
    };
    const append = (event: MessageEvent) => {
      const payload = safePayload(event);
      if (payload) setLog((current) => applyAppend(current, payload));
    };
    const reset = (event: MessageEvent) => {
      const payload = safePayload(event);
      if (payload) setLog((current) => resetLogState(current, payload));
    };
    source.addEventListener("open", () => {
      setStatus("live");
      setError(null);
    });
    source.addEventListener("error", () => setStatus("reconnecting"));
    source.addEventListener("snapshot", snapshot as EventListener);
    source.addEventListener("append", append as EventListener);
    source.addEventListener("reset", reset as EventListener);
    return () => {
      controller.abort();
      source.close();
    };
  }, [enabled, file, topic]);

  useEffect(() => {
    if (!topic || !file || !log.sequenceGap) return;
    const controller = new AbortController();
    fetchRaw(topic, file, 400, controller.signal)
      .then((payload) => setLog(applySnapshot(createLogState(file), payload)))
      .catch((fetchError) => {
        if ((fetchError as Error).name === "AbortError") return;
        setError(errorMessage(fetchError));
      });
    return () => controller.abort();
  }, [file, log.sequenceGap, topic]);

  return { log, status, error };
}

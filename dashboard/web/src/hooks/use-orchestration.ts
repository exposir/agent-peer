// [INPUT]: 依赖 react 与 ../lib/api 的 fetchOrchestration
// [OUTPUT]: 导出 useOrchestration，按根话题与家族变更签名拉取完整编排拓扑、并发泳道和黑板时间轴快照
// [POS]: dashboard/web/src/hooks 的编排流数据获取钩子，由懒加载的 FlowView 消费
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { useCallback, useEffect, useRef, useState } from "react";

import { fetchOrchestration } from "../lib/api";
import { errorMessage } from "../lib/utils";
import type { OrchestrationPayload } from "../types";

export function useOrchestration(
  rootTopic: string | null,
  generatedAt?: string | null,
) {
  const [data, setData] = useState<OrchestrationPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [requestVersion, setRequestVersion] = useState(0);
  const loadedRootRef = useRef<string | null>(null);
  const reload = useCallback(
    () => setRequestVersion((version) => version + 1),
    [],
  );

  useEffect(() => {
    if (!rootTopic) {
      loadedRootRef.current = null;
      setData(null);
      setLoading(false);
      setError(null);
      return;
    }
    const controller = new AbortController();
    const rootChanged = loadedRootRef.current !== rootTopic;
    if (rootChanged) {
      loadedRootRef.current = rootTopic;
      setData(null);
    }
    setLoading(true);
    setError(null);
    fetchOrchestration(rootTopic, controller.signal)
      .then((payload) => {
        if (controller.signal.aborted) return;
        setData(payload);
        setLoading(false);
      })
      .catch((fetchError) => {
        if (
          controller.signal.aborted ||
          (fetchError as Error).name === "AbortError"
        ) {
          return;
        }
        setLoading(false);
        setError(errorMessage(fetchError));
      });
    return () => controller.abort();
  }, [rootTopic, generatedAt, requestVersion]);

  return { data, loading, error, reload };
}

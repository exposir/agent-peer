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

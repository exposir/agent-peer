import { useCallback, useEffect, useState } from "react";

import { fetchTopic } from "../lib/api";
import { errorMessage } from "../lib/utils";
import type { TopicDetail } from "../types";

export function useTopicDetail(name: string | null) {
  const [detail, setDetail] = useState<TopicDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [requestVersion, setRequestVersion] = useState(0);
  const reload = useCallback(() => setRequestVersion((version) => version + 1), []);

  useEffect(() => {
    if (!name) {
      setDetail(null);
      setLoading(false);
      setError(null);
      return;
    }
    const controller = new AbortController();
    setDetail(null);
    setLoading(true);
    setError(null);
    fetchTopic(name, controller.signal)
      .then((value) => {
        setDetail(value);
        setLoading(false);
      })
      .catch((fetchError) => {
        if ((fetchError as Error).name === "AbortError") return;
        setLoading(false);
        setError(errorMessage(fetchError));
      });
    return () => controller.abort();
  }, [name, requestVersion]);

  return { detail, loading, error, reload };
}

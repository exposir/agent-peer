// [INPUT]: 依赖 react 与 ../lib/api 的 fetchTopic（带 AbortController 取消保护）
// [OUTPUT]: 导出 useTopicDetail，按话题名拉取完整 transcript、plan、rounds 与黑板条目并提供手动 reload
// [POS]: dashboard/web/src/hooks 的单话题详情加载钩子，供 Inspector 切换话题时异步取数
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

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

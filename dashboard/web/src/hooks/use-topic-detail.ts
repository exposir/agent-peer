// [INPUT]: 依赖 react 与 ../lib/api 的 fetchTopic（带 AbortController 取消保护）
// [OUTPUT]: 导出 useTopicDetail，按话题名拉取完整详情，并支持同话题静默刷新（refreshSignal 变化时保留旧 detail 避免骨架屏闪烁）
// [POS]: dashboard/web/src/hooks 的单话题详情加载钩子，供 Inspector 切换话题与跟踪 turns/latestLogFile/status 变化时异步取数
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { useCallback, useEffect, useRef, useState } from "react";

import { fetchTopic } from "../lib/api";
import { errorMessage } from "../lib/utils";
import type { TopicDetail } from "../types";

export function useTopicDetail(
  name: string | null,
  refreshSignal: string | null = null,
) {
  const [detail, setDetail] = useState<TopicDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [requestVersion, setRequestVersion] = useState(0);
  const detailRef = useRef<TopicDetail | null>(null);
  const nameRef = useRef<string | null>(null);
  const reload = useCallback(() => setRequestVersion((version) => version + 1), []);

  useEffect(() => {
    if (!name) {
      nameRef.current = null;
      detailRef.current = null;
      setDetail(null);
      setLoading(false);
      setError(null);
      return;
    }
    const sameTopic = nameRef.current === name;
    nameRef.current = name;
    const silent = sameTopic && detailRef.current !== null;
    const controller = new AbortController();
    if (!silent) {
      detailRef.current = null;
      setDetail(null);
      setLoading(true);
    }
    setError(null);
    fetchTopic(name, controller.signal)
      .then((value) => {
        if (controller.signal.aborted) return;
        detailRef.current = value;
        setDetail(value);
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
  }, [name, refreshSignal, requestVersion]);

  return { detail, loading, error, reload };
}

import { useCallback, useEffect, useRef, useState } from "react";

import { fetchOverview } from "../lib/api";
import { errorMessage } from "../lib/utils";
import type { Overview } from "../types";

export type ConnectionState = "connecting" | "live" | "reconnecting";

export function useOverviewStream() {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [connection, setConnection] = useState<ConnectionState>("connecting");
  const [error, setError] = useState<string | null>(null);
  const timestampRef = useRef(Number.NEGATIVE_INFINITY);
  const lastEventIdRef = useRef<string | null>(null);
  const controllerRef = useRef<AbortController | null>(null);

  const acceptOverview = useCallback((value: Overview) => {
    const timestamp = Date.parse(value?.generatedAt || "");
    if (Number.isFinite(timestamp) && timestamp < timestampRef.current) return;
    if (
      Number.isFinite(timestamp) &&
      timestamp === timestampRef.current &&
      timestamp !== Number.NEGATIVE_INFINITY
    ) {
      setError(null);
      return;
    }
    timestampRef.current = Number.isFinite(timestamp)
      ? timestamp
      : Number.NEGATIVE_INFINITY;
    setOverview(value);
    setError(null);
  }, []);

  const refresh = useCallback(async () => {
    controllerRef.current?.abort();
    controllerRef.current = new AbortController();
    try {
      lastEventIdRef.current = null;
      acceptOverview(await fetchOverview(controllerRef.current.signal));
    } catch (fetchError) {
      if ((fetchError as Error).name === "AbortError") return;
      setError(errorMessage(fetchError));
    }
  }, [acceptOverview]);

  useEffect(() => {
    void refresh();
    const source = new EventSource("/api/events");
    const onOpen = () => setConnection("live");
    const onError = () => setConnection("reconnecting");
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
    source.addEventListener("open", onOpen);
    source.addEventListener("error", onError);
    source.addEventListener("overview", onOverview as EventListener);
    return () => {
      controllerRef.current?.abort();
      source.close();
    };
  }, [acceptOverview, refresh]);

  return { overview, connection, error, refresh };
}

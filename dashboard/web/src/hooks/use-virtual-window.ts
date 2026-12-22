import { useCallback, useEffect, useRef, useState } from "react";

export interface VirtualWindowOptions {
  count: number;
  estimateHeight: number;
  overscan?: number;
  threshold?: number;
  enabled?: boolean;
}

export interface VirtualWindowState {
  containerRef: React.RefObject<HTMLDivElement | null>;
  start: number;
  end: number;
  topPad: number;
  bottomPad: number;
  virtualized: boolean;
}

/**
 * Zero-dependency O(1) viewport virtualizer for long scrollable columns and trees.
 * Renders only visible items plus overscan once count exceeds threshold, while
 * preserving exact scroll height and JSDOM test compatibility.
 */
export function useVirtualWindow({
  count,
  estimateHeight,
  overscan = 6,
  threshold = 28,
  enabled = true,
}: VirtualWindowOptions): VirtualWindowState {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(760);
  const rafRef = useRef<number | null>(null);

  const active = enabled && count > threshold;

  const syncMetrics = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    if (el.clientHeight > 0) {
      setViewportHeight((prev) =>
        Math.abs(prev - el.clientHeight) > 2 ? el.clientHeight : prev,
      );
    }
    setScrollTop((prev) =>
      Math.abs(prev - el.scrollTop) > 1 ? el.scrollTop : prev,
    );
  }, []);

  useEffect(() => {
    if (!active) return;
    const el = containerRef.current;
    if (!el) return;

    syncMetrics();

    const onScroll = () => {
      if (rafRef.current !== null) return;
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null;
        if (!containerRef.current) return;
        const nextTop = containerRef.current.scrollTop;
        setScrollTop((prev) => (Math.abs(prev - nextTop) > 1 ? nextTop : prev));
      });
    };

    el.addEventListener("scroll", onScroll, { passive: true });
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => syncMetrics());
      observer.observe(el);
    }
    return () => {
      el.removeEventListener("scroll", onScroll);
      observer?.disconnect();
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [active, syncMetrics]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    if (!active) {
      if (scrollTop !== 0) setScrollTop(0);
      return;
    }
    const maxOffset = Math.max(0, count * Math.max(24, estimateHeight) - (el.clientHeight || viewportHeight));
    if (el.scrollTop > maxOffset) {
      el.scrollTop = maxOffset;
      setScrollTop(maxOffset);
    }
  }, [active, count, estimateHeight, scrollTop, viewportHeight]);

  if (!active) {
    return {
      containerRef,
      start: 0,
      end: count,
      topPad: 0,
      bottomPad: 0,
      virtualized: false,
    };
  }

  const safeHeight = Math.max(24, estimateHeight);
  const safeViewport = Math.max(safeHeight * 4, viewportHeight);
  const maxScroll = Math.max(0, count * safeHeight - safeViewport);
  const clampedScroll = Math.min(Math.max(0, scrollTop), maxScroll);
  const start = Math.max(0, Math.floor(clampedScroll / safeHeight) - overscan);
  const visibleCount = Math.ceil(safeViewport / safeHeight);
  const end = Math.min(count, start + visibleCount + overscan * 2);

  return {
    containerRef,
    start,
    end,
    topPad: start * safeHeight,
    bottomPad: Math.max(0, (count - end) * safeHeight),
    virtualized: true,
  };
}

import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { useVirtualWindow } from "./use-virtual-window";

describe("useVirtualWindow", () => {
  it("renders all items when count is within threshold or disabled", () => {
    const { result } = renderHook(() =>
      useVirtualWindow({ count: 12, estimateHeight: 120, threshold: 24 }),
    );
    expect(result.current.virtualized).toBe(false);
    expect(result.current.start).toBe(0);
    expect(result.current.end).toBe(12);
    expect(result.current.topPad).toBe(0);
    expect(result.current.bottomPad).toBe(0);
  });

  it("caps rendered DOM window to viewport + overscan for large lists", () => {
    const { result } = renderHook(() =>
      useVirtualWindow({
        count: 500,
        estimateHeight: 100,
        overscan: 4,
        threshold: 24,
      }),
    );
    expect(result.current.virtualized).toBe(true);
    expect(result.current.start).toBe(0);
    expect(result.current.end).toBeLessThan(30);
    expect(result.current.topPad).toBe(0);
    expect(result.current.bottomPad).toBe((500 - result.current.end) * 100);
  });
});

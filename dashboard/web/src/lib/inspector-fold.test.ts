import { describe, expect, it } from "vitest";

import {
  defaultTurnExpansion,
  eventDetailMetrics,
  reconcileTurnExpansion,
  summarizeTurn,
  textMetrics,
} from "./inspector-fold";

describe("inspector folding logic", () => {
  it("expands all turns for at most two turns and only the latest two beyond that", () => {
    expect(defaultTurnExpansion([{ index: 1 }, { index: 2 }])).toEqual({
      "1": true,
      "2": true,
    });
    expect(
      defaultTurnExpansion([
        { index: 1 },
        { index: 2 },
        { index: 3 },
        { index: 4 },
      ]),
    ).toEqual({ "1": false, "2": false, "3": true, "4": true });
  });

  it("preserves manual choices, expands appended turns, and drops stale turns", () => {
    const current = { "1": false, "2": true, "3": false };
    const reconciled = reconcileTurnExpansion(
      [{ index: 2 }, { index: 3 }, { index: 4 }],
      current,
    );
    expect(reconciled).toEqual({ "2": true, "3": false, "4": true });
  });

  it("builds a one-line preview without markdown decoration", () => {
    expect(
      summarizeTurn(
        "\n### **主题：折叠测试**\n\n这是正文，包含 `code` 与 [链接](/docs)。",
      ),
    ).toBe("主题：折叠测试");
    expect(
      summarizeTurn("\n- **正文**：保留有意义的文字\n"),
    ).toBe("正文：保留有意义的文字");
  });

  it("counts content lines and non-whitespace characters", () => {
    expect(textMetrics("第一行\n\n第二行")).toEqual({ lines: 3, chars: 6 });
  });

  it("marks event detail as long only beyond four lines or 240 characters", () => {
    expect(eventDetailMetrics("a\nb\nc\nd")).toMatchObject({
      lines: 4,
      long: false,
    });
    expect(eventDetailMetrics("a\nb\nc\nd\ne")).toMatchObject({
      lines: 5,
      long: true,
    });
    expect(eventDetailMetrics("x".repeat(240))).toMatchObject({ long: false });
    expect(eventDetailMetrics("x".repeat(241))).toMatchObject({ long: true });
  });
});

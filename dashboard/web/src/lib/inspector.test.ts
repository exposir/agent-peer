import { describe, expect, it } from "vitest";

import {
  DEFAULT_INSPECTOR_TAB_ORDER,
  defaultInspectorTab,
  orderInspectorTabs,
} from "./inspector";
import { makeDetail, makeTopic } from "../test/fixtures";

describe("@partition inspector default tabs", () => {
  it("maps active statuses to Live before plan and transcript", () => {
    for (const status of ["running", "stalled", "deadlock"] as const) {
      expect(
        defaultInspectorTab(
          makeTopic(status, status, { hasPlan: true }),
          makeDetail(makeTopic(status, status, { hasPlan: true })),
        ),
      ).toBe("live");
    }
  });

  it("uses Plan for non-active planned topics and Transcript otherwise", () => {
    const planned = makeTopic("planned", "idle", { hasPlan: true });
    expect(
      defaultInspectorTab(planned, {
        ...makeDetail(planned),
        plan: { raw: "# plan", nodes: [], decisions: [] },
      }),
    ).toBe("plan");
    expect(defaultInspectorTab(makeTopic("idle", "idle"))).toBe("transcript");
    expect(
      defaultInspectorTab(
        makeTopic("discuss-root", "idle", {
          branches: ["discuss-root.b1"],
          hasBoard: true,
        }),
      ),
    ).toBe("flow");
    expect(
      defaultInspectorTab(
        makeTopic("discuss-root.b1", "merged", { parent: "discuss-root" }),
      ),
    ).toBe("flow");
    expect(
      defaultInspectorTab(
        makeTopic("discuss-root.b1", "idle", { parent: "discuss-root" }),
        undefined,
        { role: "drilled" },
      ),
    ).toBe("transcript");
    expect(
      defaultInspectorTab(
        makeTopic("discuss-root.b1", "idle", {
          parent: "discuss-root",
          branches: ["discuss-root.b1.c1"],
        }),
        undefined,
        { role: "drilled" },
      ),
    ).toBe("flow");
    expect(
      defaultInspectorTab(
        makeTopic("discuss-root", "idle", {
          branches: ["discuss-root.b1"],
          hasBoard: true,
        }),
        undefined,
        { role: "drilled", sameFamilyAsParent: true },
      ),
    ).toBe("transcript");
  });

  it("normalizes custom inspector tab order, deduplicates, and appends missing tabs", () => {
    expect(orderInspectorTabs(undefined)).toEqual([...DEFAULT_INSPECTOR_TAB_ORDER]);
    expect(orderInspectorTabs(["flow", "transcript", "flow"])).toEqual([
      "flow",
      "transcript",
      "live",
      "plan",
      "branches",
    ]);
  });
});

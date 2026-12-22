import { beforeEach, describe, expect, it } from "vitest";

import { DEFAULT_COLUMN_ORDER } from "../lib/board";
import {
  resetDashboardStoreForTests,
  useDashboardStore,
} from "./use-dashboard-store";

describe("dashboard preferences store", () => {
  beforeEach(() => {
    resetDashboardStoreForTests();
  });

  it("persists theme, view, column order, pins and manual sort through the store actions", () => {
    const store = useDashboardStore.getState();
    store.toggleTheme();
    store.setView("tree");
    store.moveColumn("running", "attention");
    store.togglePinnedTopic("pinned-topic");
    store.setManualOrder("done", ["b", "a"]);
    store.setInspectorOpen(false);

    const next = useDashboardStore.getState();
    expect(next.theme).toBe("light");
    expect(next.view).toBe("tree");
    expect(next.columnOrder.slice(0, 3)).toEqual([
      "pinned",
      "running",
      "attention",
    ]);
    expect(next.pinnedTopicNames).toEqual(["pinned-topic"]);
    expect(next.manualOrders.done).toEqual(["b", "a"]);
    expect(next.collapsedColumns.pinned).toBe(false);
    expect(next.inspectorOpen).toBe(false);

    const partialize = useDashboardStore.persist.getOptions().partialize;
    expect(partialize?.(next)).toMatchObject({
      theme: "light",
      view: "tree",
      pinnedTopicNames: ["pinned-topic"],
      manualOrders: { done: ["b", "a"] },
      inspectorOpen: false,
    });
  });

  it("keeps empty Pinned collapsed by default and synchronizes pin lifecycle", () => {
    const store = useDashboardStore.getState();
    expect(store.collapsedColumns.pinned).toBe(true);

    store.pinTopic("topic-a");
    expect(useDashboardStore.getState().collapsedColumns.pinned).toBe(false);
    expect(useDashboardStore.getState().pinnedTopicNames).toEqual(["topic-a"]);

    store.unpinTopic("topic-a");
    expect(useDashboardStore.getState().pinnedTopicNames).toEqual([]);
    expect(useDashboardStore.getState().collapsedColumns.pinned).toBe(true);
  });

  it("supports ephemeral filters and normalizes invalid column order input", () => {
    const store = useDashboardStore.getState();
    store.setFilter({ query: "yike", attentionOnly: true });
    expect(useDashboardStore.getState().filters).toMatchObject({
      query: "yike",
      attentionOnly: true,
    });
    store.resetFilters();
    expect(useDashboardStore.getState().filters).toMatchObject({
      query: "",
      attentionOnly: false,
    });

    store.setColumnOrder(["invalid" as never, "done", "done"]);
    const normalized = useDashboardStore.getState().columnOrder;
    expect(normalized).toHaveLength(DEFAULT_COLUMN_ORDER.length);
    expect(new Set(normalized).size).toBe(DEFAULT_COLUMN_ORDER.length);
    expect(normalized[0]).toBe("done");
  });
});

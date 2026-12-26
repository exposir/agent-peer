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

  it("defaults canvasHideCompleted to true and persists toolbar toggles", () => {
    const store = useDashboardStore.getState();
    expect(store.canvasHideCompleted).toBe(true);

    store.setCanvasHideCompleted(false);
    const next = useDashboardStore.getState();
    expect(next.canvasHideCompleted).toBe(false);
    const partialize = useDashboardStore.persist.getOptions().partialize;
    expect(partialize?.(next)).toMatchObject({
      canvasHideCompleted: false,
    });

    next.setCanvasHideCompleted(true);
    expect(useDashboardStore.getState().canvasHideCompleted).toBe(true);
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

  it("supports infinite route stacks with sibling swaps, breadcrumb jumps and back/forward history", () => {
    const store = useDashboardStore.getState();
    store.setSelectedTopic("root");
    expect(useDashboardStore.getState().topicStack).toEqual(["root"]);

    // Drill 3 levels deep: root -> b1 -> c1
    store.pushTopic("root.b1", 0);
    expect(useDashboardStore.getState().topicStack).toEqual(["root", "root.b1"]);
    store.pushTopic("root.b1.c1", 1);
    expect(useDashboardStore.getState().topicStack).toEqual([
      "root",
      "root.b1",
      "root.b1.c1",
    ]);

    // Click sibling b2 from depth 0 replaces the child tail cleanly
    store.pushTopic("root.b2", 0);
    expect(useDashboardStore.getState().topicStack).toEqual(["root", "root.b2"]);

    // Back & Forward restore exact stacks
    store.goBack();
    expect(useDashboardStore.getState().topicStack).toEqual([
      "root",
      "root.b1",
      "root.b1.c1",
    ]);
    store.goBack();
    expect(useDashboardStore.getState().topicStack).toEqual(["root", "root.b1"]);
    store.goForward();
    expect(useDashboardStore.getState().topicStack).toEqual([
      "root",
      "root.b1",
      "root.b1.c1",
    ]);

    // Breadcrumb jump back to depth 0
    store.jumpToStackDepth(0);
    expect(useDashboardStore.getState().topicStack).toEqual(["root"]);
    expect(useDashboardStore.getState().selectedTopic).toBe("root");
  });

  it("prunes missing topics from both the current stack and navigation history", () => {
    const store = useDashboardStore.getState();
    store.setSelectedTopic("gone-topic");
    store.setSelectedTopic("root");
    store.pushTopic("root.b1", 0);
    store.pushTopic("root.b1.gone", 1);

    store.pruneMissingTopics(new Set(["root", "root.b1"]));
    const next = useDashboardStore.getState();
    expect(next.topicStack).toEqual(["root", "root.b1"]);
    expect(next.selectedTopic).toBe("root.b1");
    expect(next.navHistory.flat()).not.toContain("gone-topic");
    expect(next.navHistory.flat()).not.toContain("root.b1.gone");
    expect(next.navHistory.length).toBeGreaterThan(0);
    expect(next.navIndex).toBeGreaterThanOrEqual(0);
    expect(next.navIndex).toBeLessThan(next.navHistory.length);

    next.goBack();
    expect(useDashboardStore.getState().topicStack).toEqual(["root"]);
    expect(useDashboardStore.getState().topicStack.flat()).not.toContain(
      "gone-topic",
    );
  });

  it("never closes the right pane when clicking the left pane's own topic or drilling back to an ancestor", () => {
    const store = useDashboardStore.getState();
    store.setSelectedTopic("b1-tech-ai");

    // Clicking b1-tech-ai itself in depth 0 opens a split drilled pane instead of being ignored
    store.pushTopic("b1-tech-ai", 0);
    expect(useDashboardStore.getState().topicStack).toEqual([
      "b1-tech-ai",
      "b1-tech-ai",
    ]);

    // Switching right pane to sibling b1-world-geopolitics
    store.pushTopic("b1-world-geopolitics", 0);
    expect(useDashboardStore.getState().topicStack).toEqual([
      "b1-tech-ai",
      "b1-world-geopolitics",
    ]);

    // Clicking the middle node (b1-tech-ai) from left pane switches right pane instead of closing it
    store.pushTopic("b1-tech-ai", 0);
    expect(useDashboardStore.getState().topicStack).toEqual([
      "b1-tech-ai",
      "b1-tech-ai",
    ]);

    // Clicking b1-tech-ai again is a clean no-op (no duplicate history entry)
    const historyLen = useDashboardStore.getState().navHistory.length;
    store.pushTopic("b1-tech-ai", 0);
    expect(useDashboardStore.getState().navHistory).toHaveLength(historyLen);

    // Drilling from right pane (depth 1) back to an ancestor pushes depth 3 (infinite loop-safe routing)
    store.pushTopic("b1-world-geopolitics", 0);
    store.pushTopic("b1-tech-ai", 1);
    expect(useDashboardStore.getState().topicStack).toEqual([
      "b1-tech-ai",
      "b1-world-geopolitics",
      "b1-tech-ai",
    ]);

    // Back restores the previous 2-pane stack cleanly
    store.goBack();
    expect(useDashboardStore.getState().topicStack).toEqual([
      "b1-tech-ai",
      "b1-world-geopolitics",
    ]);
  });

  it("defaults canvasVisualMode to dag, persists swimlane and normalizes invalid persisted values", () => {
    const store = useDashboardStore.getState();
    expect(store.canvasVisualMode).toBe("dag");
    store.setCanvasVisualMode("swimlane");
    expect(useDashboardStore.getState().canvasVisualMode).toBe("swimlane");

    const partialize = useDashboardStore.persist.getOptions().partialize;
    expect(partialize?.(useDashboardStore.getState())).toMatchObject({
      canvasVisualMode: "swimlane",
    });

    const merge = useDashboardStore.persist.getOptions().merge!;
    const merged = merge(
      { canvasVisualMode: "unknown-mode" },
      useDashboardStore.getState(),
    ) as { canvasVisualMode: string };
    expect(merged.canvasVisualMode).toBe("dag");
  });
});

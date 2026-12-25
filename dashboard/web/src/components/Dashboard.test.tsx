import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  DASHBOARD_STORE_KEY,
  resetDashboardStoreForTests,
  useDashboardStore,
} from "../store/use-dashboard-store";
import { makeOverview, makeTopic } from "../test/fixtures";
import { Dashboard } from "./Dashboard";

const hooks = vi.hoisted(() => ({
  overview: null as unknown,
  refresh: vi.fn(),
  ensureTopicSummaries: vi.fn().mockResolvedValue({ ok: true, enabled: true, queued: [] }),
}));

vi.mock("../lib/api", () => ({
  ensureTopicSummaries: (...args: unknown[]) => hooks.ensureTopicSummaries(...args),
}));

vi.mock("../hooks/use-overview-stream", () => ({
  useOverviewStream: () => ({
    overview: hooks.overview,
    connection: "live",
    error: null,
    refresh: hooks.refresh,
  }),
}));

vi.mock("../hooks/use-latest-events", () => ({
  useLatestEvents: () => ({}),
}));

vi.mock("./Inspector", async () => {
  const React = await import("react");
  return {
    Inspector: (props: { selectedTopic: string | null }) =>
      React.createElement(
        "section",
        { "data-testid": "inspector-mock" },
        props.selectedTopic || "none",
      ),
  };
});

vi.mock("react-resizable-panels", async () => {
  const React = await import("react");
  const Panel = React.forwardRef(function Panel(
    props: {
      children: React.ReactNode;
      defaultSize?: number;
      onCollapse?: () => void;
      onExpand?: () => void;
    },
    ref,
  ) {
    React.useImperativeHandle(
      ref,
      () => ({
        collapse: () => props.onCollapse?.(),
        expand: () => props.onExpand?.(),
      }),
      [props.onCollapse, props.onExpand],
    );
    return React.createElement(
      "div",
      {
        "data-testid": "panel",
        "data-default-size": String(props.defaultSize ?? ""),
      },
      props.children,
    );
  });
  return {
    Panel,
    PanelGroup: (props: { children: React.ReactNode }) =>
      React.createElement("div", null, props.children),
    PanelResizeHandle: () => React.createElement("span"),
  };
});

const runningTopic = makeTopic("running-a", "running");
const idleTopic = makeTopic("idle-b", "idle");
const overview = makeOverview([runningTopic, idleTopic]);

describe("@partition dashboard interactions", () => {
  beforeEach(() => {
    resetDashboardStoreForTests();
    hooks.overview = overview;
    hooks.refresh.mockClear();
    hooks.ensureTopicSummaries.mockClear();
    window.history.replaceState(null, "", "/");
  });

  it("opens Inspector on card click, keeps drawer layout at 52+48, supports floating prev/next stepper and persists collapse", async () => {
    const user = userEvent.setup();
    const { container } = render(<Dashboard />);
    const sizes = [...container.querySelectorAll("[data-default-size]")].map(
      (node) => node.getAttribute("data-default-size"),
    );
    expect(sizes).toEqual(["52", "48"]);

    await user.click(screen.getByLabelText("打开话题 idle-b"));
    expect(screen.getByTestId("inspector-mock")).toHaveTextContent("idle-b");

    // Floating ▲ / ▼ stepper switches adjacent visible topics directly
    const prevBtn = screen.getByRole("button", { name: "上一话题" });
    await user.click(prevBtn);
    expect(screen.getByTestId("inspector-mock")).toHaveTextContent("running-a");
    const nextBtn = screen.getByRole("button", { name: "下一话题" });
    await user.click(nextBtn);
    expect(screen.getByTestId("inspector-mock")).toHaveTextContent("idle-b");

    await user.click(screen.getByRole("button", { name: "收起检视器" }));
    expect(useDashboardStore.getState().inspectorOpen).toBe(false);
    await waitFor(() => {
      const persisted = JSON.parse(
        window.localStorage.getItem(DASHBOARD_STORE_KEY) || "{}",
      );
      expect(persisted.state.inspectorOpen).toBe(false);
    });
    expect(screen.getByRole("button", { name: "展开检视器" })).toBeVisible();

    await user.click(screen.getByRole("button", { name: "展开检视器" }));
    expect(useDashboardStore.getState().inspectorOpen).toBe(true);
  });

  it("supports Cmd+K, slash focus and Escape clearing the search", async () => {
    const user = userEvent.setup();
    render(<Dashboard />);
    const search = screen.getByRole("textbox", { name: "全局搜索" });

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(search).toHaveFocus();

    document.body.focus();
    fireEvent.keyDown(window, { key: "/" });
    expect(search).toHaveFocus();

    await user.type(search, "idle");
    expect(screen.getByRole("button", { name: /命中 1\/2/ })).toBeVisible();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(search).toHaveValue(""));
    expect(screen.queryByRole("button", { name: /命中/ })).not.toBeInTheDocument();
  });

  it("auto-prefetches AI summaries for visible stale topics without duplicate calls for same fingerprint", async () => {
    const staleTopic = makeTopic("stale-a", "idle", {
      summaryStale: true,
      summaryFingerprint: "v1:t1:b0",
    });
    const freshTopic = makeTopic("fresh-b", "idle", {
      summaryStale: false,
      summaryFingerprint: "v1:t1:b0",
      displayTitle: "已有缓存标题",
    });
    hooks.overview = makeOverview([staleTopic, freshTopic]);

    const { rerender } = render(<Dashboard />);
    await waitFor(() => {
      expect(hooks.ensureTopicSummaries).toHaveBeenCalledTimes(1);
    });
    expect(hooks.ensureTopicSummaries).toHaveBeenCalledWith(["stale-a"]);

    // Re-rendering with same fingerprint must not trigger duplicate summary request
    rerender(<Dashboard />);
    await new Promise((r) => setTimeout(r, 320));
    expect(hooks.ensureTopicSummaries).toHaveBeenCalledTimes(1);
  });

  it("forces overview refresh when the Electron shell requests a refresh", () => {
    let triggerRefresh: (() => void) | undefined;
    window.peerDashboard = {
      isElectron: true,
      onSelectTopic: vi.fn(),
      onRefreshOverview: (callback) => {
        triggerRefresh = callback;
      },
    };
    try {
      render(<Dashboard />);
      expect(triggerRefresh).toBeTypeOf("function");
      triggerRefresh?.();
      expect(hooks.refresh).toHaveBeenCalledWith({ force: true });
    } finally {
      window.peerDashboard = undefined;
      window.peerDesktop = undefined;
    }
  });

  it("auto-selects active root task and opens child via [root, child] infinite route stack when nested child row is clicked", async () => {
    const user = userEvent.setup();
    const root = makeTopic("discuss-root", "idle", {
      turns: 0,
      displayTitle: "全局盘点主任务",
      branches: ["discuss-root.b1"],
    });
    const child = makeTopic("discuss-root.b1", "running", {
      parent: "discuss-root",
      displayTitle: "子分支盘点",
    });
    hooks.overview = makeOverview([root, child]);

    const { container } = render(<Dashboard />);
    // Auto-selects the root orchestration task promoted to Running
    expect(screen.getByTestId("inspector-mock")).toHaveTextContent("discuss-root");
    expect(useDashboardStore.getState().topicStack).toEqual(["discuss-root"]);

    // Clicking nested child opens [root, child] stack so back navigates directly to root
    const childRow = container.querySelector(
      '[data-child-row="discuss-root.b1"]',
    ) as HTMLElement;
    await user.click(childRow);
    expect(screen.getByTestId("inspector-mock")).toHaveTextContent("discuss-root.b1");
    expect(useDashboardStore.getState().topicStack).toEqual([
      "discuss-root",
      "discuss-root.b1",
    ]);
  });
});

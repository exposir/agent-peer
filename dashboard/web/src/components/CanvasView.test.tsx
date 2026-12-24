import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  resetDashboardStoreForTests,
  useDashboardStore,
} from "../store/use-dashboard-store";
import { makeTopic } from "../test/fixtures";
import { CanvasView } from "./CanvasView";

describe("@partition CanvasView infinite orchestration whiteboard", () => {
  beforeEach(() => {
    resetDashboardStoreForTests();
  });

  it("shows empty active overlay with 1-click jump to recent orchestrations", async () => {
    const user = userEvent.setup();
    const topics = [
      makeTopic("recent-root", "merged", {
        displayTitle: "历史协同主任务",
        branches: ["recent-root.b1"],
      }),
      makeTopic("recent-root.b1", "merged", {
        parent: "recent-root",
        displayTitle: "子调研分支",
      }),
    ];
    const onSelect = vi.fn();
    const onSelectChild = vi.fn();

    render(
      <CanvasView
        topics={topics}
        latestEvents={{}}
        onSelect={onSelect}
        onSelectChild={onSelectChild}
      />,
    );

    expect(
      screen.getByText("当前没有正在运行或待处理的 Agent 编排"),
    ).toBeVisible();
    const jumpBtn = screen.getByRole("button", {
      name: /查看最近 1 组编排拓扑/,
    });
    await user.click(jumpBtn);

    expect(useDashboardStore.getState().canvasMode).toBe("recent");
    expect(screen.getByText("子调研分支")).toBeVisible();

    await user.click(screen.getByText("子调研分支"));
    expect(onSelectChild).toHaveBeenCalledWith(
      "recent-root",
      "recent-root.b1",
      ["recent-root", "recent-root.b1"],
    );
  });

  it("renders running clusters and supports zoom, map toggle, fit, and node click", async () => {
    const user = userEvent.setup();
    const topics = [
      makeTopic("active-root", "running", {
        displayTitle: "并发排查主任务",
        branches: ["active-root.b1"],
        hasBoard: true,
      }),
      makeTopic("active-root.b1", "running", {
        parent: "active-root",
        displayTitle: "代码审阅子代理",
      }),
    ];
    const onSelect = vi.fn();
    const onSelectChild = vi.fn();

    const { container } = render(
      <CanvasView
        topics={topics}
        latestEvents={{
          "active-root.b1": {
            seq: 1,
            kind: "assistant_text",
            title: "analyzing diff",
            detail: "",
          },
        }}
        onSelect={onSelect}
        onSelectChild={onSelectChild}
      />,
    );

    expect(screen.getByText("2 节点运行中")).toBeVisible();
    expect(screen.getByText("SHARED BOARD")).toBeVisible();
    expect(container.querySelector("[data-canvas-minimap]")).toBeTruthy();

    // Toggle minimap off & back on
    const mapBtn = container.querySelector(
      '[data-canvas-action="map"]',
    ) as HTMLButtonElement;
    await user.click(mapBtn);
    expect(container.querySelector("[data-canvas-minimap]")).toBeNull();
    await user.click(mapBtn);
    expect(container.querySelector("[data-canvas-minimap]")).toBeTruthy();

    // Zoom in & reset to 100%
    const zoomIn = container.querySelector(
      '[data-canvas-action="zoom-in"]',
    ) as HTMLButtonElement;
    const zoomReset = container.querySelector(
      '[data-canvas-action="zoom-reset"]',
    ) as HTMLButtonElement;
    const initialZoom = zoomReset.textContent;
    await user.click(zoomIn);
    expect(zoomReset.textContent).not.toBe(initialZoom);
    await user.click(zoomReset);
    expect(zoomReset.textContent).toBe("100%");

    // Clicking root node calls onSelect
    const rootCard = container.querySelector(
      '[data-canvas-node="active-root"]',
    ) as HTMLElement;
    await user.click(rootCard);
    expect(onSelect).toHaveBeenCalledWith("active-root");
  });
});

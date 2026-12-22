import React from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { makeTopic } from "../test/fixtures";
import { InspectorDock } from "./InspectorDock";

vi.mock("./Inspector", async () => {
  const React = await import("react");
  return {
    Inspector: (props: {
      selectedTopic: string | null;
      parentPaneTopic?: string | null;
      paneRole?: string;
      routeNav?: React.ReactNode;
      onDrill?: (name: string) => void;
      onCollapse: () => void;
    }) =>
      React.createElement(
        "section",
        {
          "data-testid": "single-drawer",
          "data-topic": props.selectedTopic || "",
          "data-parent": props.parentPaneTopic || "",
          "data-role": props.paneRole || "",
        },
        props.routeNav,
        React.createElement("span", null, props.selectedTopic || "empty"),
        React.createElement(
          "button",
          {
            type: "button",
            onClick: () => props.onDrill?.(`${props.selectedTopic}.child`),
          },
          `drill-${props.selectedTopic}`,
        ),
        React.createElement(
          "button",
          { type: "button", onClick: props.onCollapse },
          `close-${props.selectedTopic}`,
        ),
      ),
  };
});

describe("InspectorDock Feishu-style single-drawer infinite routing", () => {
  const topics = [
    makeTopic("root", "idle", {
      branches: ["root.b1"],
      displayTitle: "主话题：无极路由重构",
    }),
    makeTopic("root.b1", "running", {
      parent: "root",
      branches: ["root.b1.c1"],
      displayTitle: "前端抽屉栈实现",
    }),
    makeTopic("root.b1.c1", "idle", { parent: "root.b1" }),
    makeTopic("root.b2", "idle", { parent: "root" }),
  ];

  it("hides route nav cleanly at depth 1 when there is no navigation history", () => {
    render(
      <InspectorDock
        topics={topics}
        topicStack={["root"]}
        navHistory={[["root"]]}
        navIndex={0}
        navTransition={{ seq: 1, kind: "reset" }}
        wide={false}
        canGoBack={false}
        canGoForward={false}
        onToggleWide={vi.fn()}
        onSelectRoot={vi.fn()}
        onPushTopic={vi.fn()}
        onPopTopic={vi.fn()}
        onJumpDepth={vi.fn()}
        onGoBack={vi.fn()}
        onGoForward={vi.fn()}
        onJumpHistory={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );

    const drawer = screen.getByTestId("single-drawer");
    expect(drawer).toHaveAttribute("data-topic", "root");
    expect(drawer).toHaveAttribute("data-role", "primary");
    expect(screen.queryByRole("button", { name: /返回|后退/ })).toBeNull();
  });

  it("renders a single spacious drawer with < back hover stack dropdown, > forward dropdown, and close-all ×", async () => {
    const user = userEvent.setup();
    const onPushTopic = vi.fn();
    const onPopTopic = vi.fn();
    const onJumpDepth = vi.fn();
    const onGoBack = vi.fn();
    const onGoForward = vi.fn();
    const onJumpHistory = vi.fn();
    const onCollapse = vi.fn();

    render(
      <InspectorDock
        topics={topics}
        topicStack={["root", "root.b1", "root.b1.c1"]}
        navHistory={[
          ["root"],
          ["root", "root.b1"],
          ["root", "root.b1", "root.b1.c1"],
          ["root", "root.b1", "root.b1.c1", "root.b2"],
        ]}
        navIndex={2}
        navTransition={{ seq: 3, kind: "push" }}
        wide={false}
        canGoBack
        canGoForward
        onToggleWide={vi.fn()}
        onSelectRoot={vi.fn()}
        onPushTopic={onPushTopic}
        onPopTopic={onPopTopic}
        onJumpDepth={onJumpDepth}
        onGoBack={onGoBack}
        onGoForward={onGoForward}
        onJumpHistory={onJumpHistory}
        onRefresh={vi.fn()}
        onCollapse={onCollapse}
      />,
    );

    const drawer = screen.getByTestId("single-drawer");
    expect(drawer).toHaveAttribute("data-topic", "root.b1.c1");
    expect(drawer).toHaveAttribute("data-parent", "root.b1");
    expect(drawer).toHaveAttribute("data-role", "drilled");

    // Hovering < reveals the reverse-ordered Feishu route stack menu (L2 -> L1)
    const backBtn = screen.getByRole("button", { name: "返回上一层 (⌘[)" });
    await user.hover(backBtn);
    const backMenu = screen.getByRole("menu", { name: "路由栈历史" });
    const items = within(backMenu).getAllByRole("menuitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveAttribute("data-route-stack-item", "root.b1");
    expect(items[0]).toHaveTextContent("前端抽屉栈实现");
    expect(items[1]).toHaveAttribute("data-route-stack-item", "root");
    expect(items[1]).toHaveTextContent("主话题：无极路由重构");

    // Clicking L1 jumps directly to depth 0
    await user.click(items[1]);
    expect(onJumpDepth).toHaveBeenCalledWith(0);

    // Clicking < directly steps back via goBack (preserving forward stack)
    await user.click(backBtn);
    expect(onGoBack).toHaveBeenCalledTimes(1);

    // Hovering > reveals forward stack dropdown and clicking jumps directly
    const fwdBtn = screen.getByRole("button", { name: "前进 (⌘])" });
    await user.hover(fwdBtn);
    const fwdMenu = screen.getByRole("menu", { name: "前进历史" });
    await user.click(within(fwdMenu).getByRole("menuitem"));
    expect(onJumpHistory).toHaveBeenCalledWith(3);

    // Clicking > invokes goForward
    await user.click(fwdBtn);
    expect(onGoForward).toHaveBeenCalledTimes(1);

    // Drilling pushes depth 2 -> depth 3
    await user.click(screen.getByRole("button", { name: "drill-root.b1.c1" }));
    expect(onPushTopic).toHaveBeenCalledWith("root.b1.c1.child", 2);

    // Clicking × closes the entire drawer regardless of depth
    await user.click(screen.getByRole("button", { name: "close-root.b1.c1" }));
    expect(onCollapse).toHaveBeenCalledTimes(1);
    expect(onPopTopic).not.toHaveBeenCalled();
  });

  it("keeps paired < and > buttons visible without layout shift when only one direction is available", () => {
    render(
      <InspectorDock
        topics={topics}
        topicStack={["root", "root.b1"]}
        navHistory={[["root"], ["root", "root.b1"]]}
        navIndex={1}
        navTransition={{ seq: 2, kind: "push" }}
        wide={false}
        canGoBack
        canGoForward={false}
        onToggleWide={vi.fn()}
        onSelectRoot={vi.fn()}
        onPushTopic={vi.fn()}
        onPopTopic={vi.fn()}
        onJumpDepth={vi.fn()}
        onGoBack={vi.fn()}
        onGoForward={vi.fn()}
        onJumpHistory={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "返回上一层 (⌘[)" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "前进 (⌘])" })).toBeDisabled();
  });
});

import React from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { makeTopic } from "../test/fixtures";
import { InspectorDock } from "./InspectorDock";

vi.mock("./Inspector", async () => {
  const React = await import("react");
  return {
    Inspector: (props: {
      selectedTopic: string | null;
      paneRole?: string;
      highlightedTopic?: string | null;
      onDrill?: (name: string) => void;
      onCollapse: () => void;
    }) =>
      React.createElement(
        "section",
        {
          "data-testid": `pane-${props.paneRole || "primary"}`,
          "data-topic": props.selectedTopic || "",
          "data-highlighted": props.highlightedTopic || "",
        },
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

describe("InspectorDock infinite routing and stacking panes", () => {
  const topics = [
    makeTopic("root", "idle", { branches: ["root.b1"] }),
    makeTopic("root.b1", "idle", { parent: "root", branches: ["root.b1.c1"] }),
    makeTopic("root.b1.c1", "idle", { parent: "root.b1" }),
  ];

  it("renders side-by-side parent + drilled child panes with breadcrumbs and back/forward controls", async () => {
    const user = userEvent.setup();
    const onPushTopic = vi.fn();
    const onPopTopic = vi.fn();
    const onJumpDepth = vi.fn();
    const onGoBack = vi.fn();
    const onGoForward = vi.fn();

    render(
      <InspectorDock
        topics={topics}
        topicStack={["root", "root.b1", "root.b1.c1"]}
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
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );

    // Shows top 2 panes side-by-side (depth 1 = parent, depth 2 = drilled child)
    const parentPane = screen.getByTestId("pane-primary");
    const childPane = screen.getByTestId("pane-drilled");
    expect(parentPane).toHaveAttribute("data-topic", "root.b1");
    expect(parentPane).toHaveAttribute("data-highlighted", "root.b1.c1");
    expect(childPane).toHaveAttribute("data-topic", "root.b1.c1");

    // Breadcrumb shows all 3 levels and jumps to level 0 on click
    await user.click(screen.getByRole("button", { name: "root" }));
    expect(onJumpDepth).toHaveBeenCalledWith(0);

    // Back / Forward buttons invoke history callbacks
    await user.click(screen.getByRole("button", { name: "后退 (⌘[)" }));
    expect(onGoBack).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "前进 (⌘])" }));
    expect(onGoForward).toHaveBeenCalledTimes(1);

    // Drilling from child pane pushes depth 2 -> depth 3
    await user.click(screen.getByRole("button", { name: "drill-root.b1.c1" }));
    expect(onPushTopic).toHaveBeenCalledWith("root.b1.c1.child", 2);

    // Closing child pane pops one level
    await user.click(screen.getByRole("button", { name: "close-root.b1.c1" }));
    expect(onPopTopic).toHaveBeenCalledTimes(1);
  });
});

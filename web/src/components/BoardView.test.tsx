import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { resetDashboardStoreForTests, useDashboardStore } from "../store/use-dashboard-store";
import { makeTopic } from "../test/fixtures";
import { BoardView } from "./BoardView";

const topics = [
  makeTopic("stalled-a", "stalled"),
  makeTopic("running-a", "running"),
];

describe("@partition board interactions", () => {
  beforeEach(() => {
    resetDashboardStoreForTests();
  });

  it("renders an empty Pinned as a titled rail and expands it on click", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <BoardView topics={topics} latestEvents={{}} onSelect={vi.fn()} />,
    );
    const pinned = container.querySelector('[data-column="pinned"]')!;
    expect(pinned).toHaveAttribute("data-collapsed", "true");
    expect(within(pinned as HTMLElement).getByText("Pinned")).toBeVisible();

    await user.click(
      screen.getByRole("button", { name: "展开 Pinned 列" }),
    );
    expect(pinned).toHaveAttribute("data-collapsed", "false");
  });

  it("auto-expands Pinned on pin and collapses again after the last unpin", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <BoardView topics={topics} latestEvents={{}} onSelect={vi.fn()} />,
    );
    const card = container.querySelector(
      '[data-topic-card="stalled-a"]',
    ) as HTMLElement;
    await user.click(within(card).getByRole("button", { name: "置顶关注" }));

    const pinned = container.querySelector('[data-column="pinned"]')!;
    expect(pinned).toHaveAttribute("data-collapsed", "false");
    expect(
      pinned.querySelector('[data-topic-card="stalled-a"]'),
    ).not.toBeNull();

    const pinnedCard = pinned.querySelector(
      '[data-topic-card="stalled-a"]',
    ) as HTMLElement;
    await user.click(
      within(pinnedCard).getByRole("button", { name: "取消置顶" }),
    );
    expect(pinned).toHaveAttribute("data-collapsed", "true");
    expect(useDashboardStore.getState().pinnedTopicNames).toEqual([]);
  });

  it("keeps a collapsed column identifiable and expands when its whole rail is clicked", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <BoardView topics={topics} latestEvents={{}} onSelect={vi.fn()} />,
    );
    const attention = container.querySelector(
      '[data-column="attention"]',
    ) as HTMLElement;
    await user.click(
      within(attention).getByRole("button", { name: "折叠 Attention" }),
    );
    expect(attention).toHaveAttribute("data-collapsed", "true");
    expect(within(attention).getByText("Attention")).toBeVisible();
    expect(within(attention).getByText("1")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "展开 Attention 列" }),
    );
    expect(attention).toHaveAttribute("data-collapsed", "false");
  });

  it("selects a card with Enter and Space without hijacking the drag handle", async () => {
    const onSelect = vi.fn();
    const { container } = render(
      <BoardView topics={topics} latestEvents={{}} onSelect={onSelect} />,
    );
    const card = container.querySelector(
      '[data-topic-card="running-a"]',
    ) as HTMLElement;
    fireEvent.keyDown(card, { key: "Enter" });
    fireEvent.keyDown(card, { key: " " });
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(onSelect).toHaveBeenCalledWith("running-a");

    const dragHandle = within(card).getByRole("button", {
      name: "拖拽 running-a",
    });
    fireEvent.keyDown(dragHandle, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledTimes(2);
  });
});

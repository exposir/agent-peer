import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { resetDashboardStoreForTests, useDashboardStore } from "../store/use-dashboard-store";
import { makeTopic } from "../test/fixtures";
import { BoardView } from "./BoardView";

const apiMocks = vi.hoisted(() => ({
  clearDeadlock: vi.fn(),
  clearDeadlocks: vi.fn(),
  stopRound: vi.fn(),
}));

vi.mock("../lib/api", () => apiMocks);

const topics = [
  makeTopic("stalled-a", "stalled"),
  makeTopic("running-a", "running"),
];

describe("@partition board interactions", () => {
  beforeEach(() => {
    resetDashboardStoreForTests();
    apiMocks.clearDeadlock.mockReset().mockResolvedValue({
      ok: true,
      topic: "deadlock-a",
      cleared: true,
      markerRemoved: true,
      message: "已解除死锁",
    });
    apiMocks.clearDeadlocks.mockReset().mockResolvedValue({
      ok: true,
      cleared: ["deadlock-a", "deadlock-b"],
      skipped: [],
      message: "已清理 2 个死锁",
    });
    apiMocks.stopRound.mockReset().mockResolvedValue({
      ok: true,
      message: "已发送停止信号",
    });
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
    expect(
      within(attention).queryByRole("button", { name: "清死锁" }),
    ).toBeNull();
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
    // Clicking the card body selects reliably while clicking the drag handle stays isolated
    fireEvent.click(dragHandle);
    expect(onSelect).toHaveBeenCalledTimes(2);
    fireEvent.click(card);
    expect(onSelect).toHaveBeenCalledTimes(3);
  });

  it("opens a confirmation and clears one deadlock without selecting the card", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onRefresh = vi.fn();
    const deadlock = makeTopic("deadlock-a", "deadlock");
    const { container } = render(
      <BoardView
        topics={[deadlock, ...topics]}
        latestEvents={{}}
        onSelect={onSelect}
        onRefresh={onRefresh}
      />,
    );
    const card = container.querySelector(
      '[data-topic-card="deadlock-a"]',
    ) as HTMLElement;
    await user.click(
      within(card).getByRole("button", { name: "解除死锁 deadlock-a" }),
    );
    expect(onSelect).not.toHaveBeenCalled();
    expect(
      screen.getByRole("dialog", { name: "解除死锁" }),
    ).toHaveTextContent("历史数据全部保留");

    await user.click(screen.getByRole("button", { name: "确认解除" }));
    await waitFor(() => {
      expect(apiMocks.clearDeadlock).toHaveBeenCalledWith("deadlock-a");
      expect(onRefresh).toHaveBeenCalledTimes(1);
    });
  });

  it.each(["running-a", "stalled-a"] as const)(
    "stops %s from its card after confirmation",
    async (name) => {
      const user = userEvent.setup();
      const { container } = render(
        <BoardView topics={topics} latestEvents={{}} onSelect={vi.fn()} />,
      );
      const card = container.querySelector(
        `[data-topic-card="${name}"]`,
      ) as HTMLElement;
      await user.click(
        within(card).getByRole("button", {
          name: `停止轮次 ${name}`,
        }),
      );
      expect(
        screen.getByRole("dialog", { name: "停止当前轮次" }),
      ).toHaveTextContent("SIGTERM");
      await user.click(screen.getByRole("button", { name: "确认停轮" }));
      await waitFor(() => {
        expect(apiMocks.stopRound).toHaveBeenCalledWith(name);
      });
    },
  );

  it("batch-clears deadlocks from the Attention header", async () => {
    const user = userEvent.setup();
    const deadlocks = [
      makeTopic("deadlock-a", "deadlock"),
      makeTopic("deadlock-b", "deadlock"),
    ];
    const { container } = render(
      <BoardView
        topics={[...deadlocks, ...topics]}
        latestEvents={{}}
        onSelect={vi.fn()}
      />,
    );
    const attention = container.querySelector(
      '[data-column="attention"]',
    ) as HTMLElement;
    const clear = within(attention).getByRole("button", {
      name: "清死锁",
    });
    expect(clear).toHaveAttribute("data-column-action", "clear-deadlocks");
    await user.click(clear);
    const dialog = screen.getByRole("dialog", {
      name: "批量解除 2 个死锁",
    });
    expect(dialog).toHaveTextContent("deadlock-a");
    expect(within(dialog).getByText(/deadlock-a/)).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "确认解除 2 个" }),
    );
    await waitFor(() => {
      expect(apiMocks.clearDeadlocks).toHaveBeenCalledWith([
        "deadlock-a",
        "deadlock-b",
      ]);
    });
  });

  it("renders human displayTitle, displaySummary, and compact topic ID chip on summarized cards", () => {
    const summarized = makeTopic("claude-20261222-173329", "idle", {
      displayTitle: "今日新闻三路并行检索",
      displaySummary: "3 路检索已归档，汇总 21 条核实新闻。",
      summarySource: "ai",
      summaryModel: "group/deepseek1214[1m]",
    });
    const { container } = render(
      <BoardView topics={[summarized, ...topics]} latestEvents={{}} onSelect={vi.fn()} />,
    );
    const card = container.querySelector(
      '[data-topic-card="claude-20261222-173329"]',
    ) as HTMLElement;
    expect(within(card).getByText("今日新闻三路并行检索")).toBeVisible();
    expect(within(card).getByText("3 路检索已归档，汇总 21 条核实新闻。")).toBeVisible();
    expect(within(card).getByText("claude-20261222-173329")).toBeVisible();
  });
});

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
      within(attention).queryByRole("button", { name: "清残留锁" }),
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
      within(card).getByRole("button", { name: "清理残留锁 deadlock-a" }),
    );
    expect(onSelect).not.toHaveBeenCalled();
    expect(
      screen.getByRole("dialog", { name: "清理残留锁" }),
    ).toHaveTextContent("历史数据全部保留");

    await user.click(screen.getByRole("button", { name: "确认清理" }));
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
      name: "清残留锁",
    });
    expect(clear).toHaveAttribute("data-column-action", "clear-deadlocks");
    await user.click(clear);
    const dialog = screen.getByRole("dialog", {
      name: "批量清理 2 个残留锁",
    });
    expect(dialog).toHaveTextContent("deadlock-a");
    expect(within(dialog).getByText(/deadlock-a/)).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "确认清理 2 个" }),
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

  it("nests running child agents inside their root card, routes child click via onSelectChild, and folds done children by default", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onSelectChild = vi.fn();

    const activeRoot = makeTopic("discuss-20261224-113740", "idle", {
      turns: 0,
      displayTitle: "本机可升级项全局盘点",
      branches: ["discuss-20261224-113740.b1-brew", "discuss-20261224-113740.b2-cli"],
    });
    const child1 = makeTopic("discuss-20261224-113740.b1-brew", "running", {
      parent: "discuss-20261224-113740",
      displayTitle: "盘点 Homebrew 升级项",
    });
    const child2 = makeTopic("discuss-20261224-113740.b2-cli", "running", {
      parent: "discuss-20261224-113740",
      displayTitle: "盘点 AI CLI 版本",
    });

    const doneRoot = makeTopic("done-root", "idle", {
      displayTitle: "历史已完成主任务",
      branches: ["done-root.b1"],
    });
    const doneChild = makeTopic("done-root.b1", "idle", {
      parent: "done-root",
      displayTitle: "历史已完成子分支",
    });

    const { container } = render(
      <BoardView
        topics={[activeRoot, child1, child2, doneRoot, doneChild]}
        latestEvents={{}}
        onSelect={onSelect}
        onSelectChild={onSelectChild}
      />,
    );

    // Active anchor is promoted to Running and children are nested inside it (not top-level cards)
    const runningCol = container.querySelector('[data-column="running"]') as HTMLElement;
    const activeCard = runningCol.querySelector(
      '[data-topic-card="discuss-20261224-113740"]',
    ) as HTMLElement;
    expect(activeCard).not.toBeNull();
    expect(runningCol.querySelector('[data-topic-card="discuss-20261224-113740.b1-brew"]')).toBeNull();
    expect(within(activeCard).getByText("2/2 子Agent")).toBeVisible();
    expect(within(activeCard).getByText("盘点 Homebrew 升级项")).toBeVisible();

    // Clicking a nested child row routes via onSelectChild(root, child) without selecting the root card
    await user.click(
      activeCard.querySelector('[data-child-row="discuss-20261224-113740.b1-brew"]') as HTMLElement,
    );
    expect(onSelectChild).toHaveBeenCalledWith(
      "discuss-20261224-113740",
      "discuss-20261224-113740.b1-brew",
      ["discuss-20261224-113740", "discuss-20261224-113740.b1-brew"],
    );
    expect(onSelect).not.toHaveBeenCalled();

    // Done root collapses its children by default and expands on toggle click
    const doneCol = container.querySelector('[data-column="done"]') as HTMLElement;
    const doneCard = doneCol.querySelector('[data-topic-card="done-root"]') as HTMLElement;
    expect(doneCard).not.toBeNull();
    expect(within(doneCard).queryByText("历史已完成子分支")).toBeNull();
    await user.click(
      doneCard.querySelector('[data-children-toggle="done-root"]') as HTMLElement,
    );
    expect(within(doneCard).getByText("历史已完成子分支")).toBeVisible();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("collects deadlocked child branches in Attention batch clear-deadlocks action", async () => {
    const user = userEvent.setup();
    const root = makeTopic("parent-deadlock", "idle", {
      turns: 0,
      branches: ["parent-deadlock.b1"],
    });
    const deadlockedChild = makeTopic("parent-deadlock.b1", "deadlock", {
      parent: "parent-deadlock",
    });
    const { container } = render(
      <BoardView
        topics={[root, deadlockedChild]}
        latestEvents={{}}
        onSelect={vi.fn()}
      />,
    );
    const attention = container.querySelector('[data-column="attention"]') as HTMLElement;
    const clear = within(attention).getByRole("button", { name: "清残留锁" });
    await user.click(clear);
    const dialog = screen.getByRole("dialog", { name: "清理残留锁" });
    expect(dialog).toHaveTextContent("parent-deadlock.b1");
    await user.click(screen.getByRole("button", { name: "确认清理" }));
    await waitFor(() => {
      expect(apiMocks.clearDeadlock).toHaveBeenCalledWith("parent-deadlock.b1");
    });
  });

  it("shows resource queue badge when running topic is waiting on --uses lock", () => {
    const queued = makeTopic("queued-deploy", "running", {
      running: {
        pid: 4321,
        alive: true,
        elapsedSec: 45,
        timeoutSec: 1800,
        uses: ["deploy"],
        phase: "queue_resources",
        outputMode: "stream",
        lastLogAgeSec: 45,
        stalled: false,
        latestLogFile: null,
        sid: null,
        token: null,
        children: [],
      },
    });
    const { container } = render(
      <BoardView topics={[queued]} latestEvents={{}} onSelect={vi.fn()} />,
    );
    const card = container.querySelector('[data-topic-card="queued-deploy"]') as HTMLElement;
    expect(within(card).getByText("等资源 deploy")).toBeVisible();
  });

  it("passes full 3-level ancestor path [root, b1, b1.c1] when clicking a deep grandchild row", async () => {
    const user = userEvent.setup();
    const onSelectChild = vi.fn();
    const root = makeTopic("root", "idle", { branches: ["root.b1"] });
    const mid = makeTopic("root.b1", "idle", {
      parent: "root",
      branches: ["root.b1.c1"],
    });
    const leaf = makeTopic("root.b1.c1", "running", {
      parent: "root.b1",
      displayTitle: "三层孙分支",
    });
    const { container } = render(
      <BoardView
        topics={[root, mid, leaf]}
        latestEvents={{}}
        onSelect={vi.fn()}
        onSelectChild={onSelectChild}
      />,
    );
    await user.click(
      container.querySelector('[data-child-row="root.b1.c1"]') as HTMLElement,
    );
    expect(onSelectChild).toHaveBeenCalledWith("root", "root.b1.c1", [
      "root",
      "root.b1",
      "root.b1.c1",
    ]);
  });

  it("shows agent · model on cards and rerenders when a topic model arrives", () => {
    const withoutModel = makeTopic("model-card", "idle", { agent: "agy" });
    const { container, rerender } = render(
      <BoardView topics={[withoutModel]} latestEvents={{}} onSelect={vi.fn()} />,
    );
    let card = container.querySelector(
      '[data-topic-card="model-card"]',
    ) as HTMLElement;
    expect(within(card).queryByText(/agy ·/)).toBeNull();

    const withModel = makeTopic("model-card", "idle", {
      agent: "agy",
      model: "gemini-4-neon-high",
    });
    rerender(
      <BoardView topics={[withModel]} latestEvents={{}} onSelect={vi.fn()} />,
    );
    card = container.querySelector(
      '[data-topic-card="model-card"]',
    ) as HTMLElement;
    const modelChip = within(card).getByText("agy · gemini-4-neon-high");
    expect(modelChip).toBeVisible();
    expect(modelChip.closest(".meta-chip")).toHaveAttribute(
      "title",
      "agy · gemini-4-neon-high",
    );
  });

  it("renders needs_you topics in Attention with a 需要你 badge", () => {
    const waiting = makeTopic("waiting-on-user", "failed", {
      peerState: "needs_you",
    });
    const { container } = render(
      <BoardView
        topics={[waiting]}
        latestEvents={{}}
        onSelect={vi.fn()}
      />,
    );
    const attention = container.querySelector(
      '[data-column="attention"]',
    ) as HTMLElement;
    const card = attention.querySelector(
      '[data-topic-card="waiting-on-user"]',
    ) as HTMLElement;
    expect(card).not.toBeNull();
    expect(within(card).getByText("需要你")).toBeVisible();
    expect(card.querySelector('[data-peer-state="needs_you"]')).not.toBeNull();
  });
});

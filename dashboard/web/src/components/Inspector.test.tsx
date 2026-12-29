import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  resetDashboardStoreForTests,
  useDashboardStore,
} from "../store/use-dashboard-store";
import {
  makeDetail,
  makeRound,
  makeTopic,
  makeTurn,
} from "../test/fixtures";
import type { LogState } from "../lib/log-state";
import { Inspector } from "./Inspector";

const apiMocks = vi.hoisted(() => ({
  clearDeadlock: vi.fn(),
  clearDeadlocks: vi.fn(),
  ensureTopicSummaries: vi.fn(),
  fetchOrchestration: vi.fn(() => new Promise(() => {})),
  killChild: vi.fn(),
  stopRound: vi.fn(),
}));

vi.mock("../lib/api", () => apiMocks);

const mocks = vi.hoisted(() => ({
  detail: null as unknown,
  detailHookArgs: { name: null as string | null, signal: null as string | null },
  logStreamArgs: { topic: null as string | null, file: null as string | null, enabled: false },
  log: {
    file: "002-codex.log",
    offset: 100,
    events: [{ seq: 1, kind: "text", title: "event" }],
    rawText: "",
    sequenceGap: false,
    awaitingSnapshot: false,
  } as LogState,
  reload: vi.fn(),
}));

vi.mock("../hooks/use-topic-detail", () => ({
  useTopicDetail: (name: string | null, signal: string | null = null) => {
    mocks.detailHookArgs = { name, signal };
    return {
      detail: mocks.detail,
      loading: false,
      error: null,
      reload: mocks.reload,
    };
  },
}));

vi.mock("../hooks/use-log-stream", () => ({
  useLogStream: (topic: string | null, file: string | null, enabled: boolean) => {
    mocks.logStreamArgs = { topic, file, enabled };
    return {
      log: mocks.log,
      status: "live",
      error: null,
    };
  },
}));

const runningTopic = makeTopic("running-topic", "running");
const plannedTopic = makeTopic("planned-topic", "idle", { hasPlan: true });
const idleTopic = makeTopic("idle-topic", "idle");
const otherIdleTopic = makeTopic("other-idle-topic", "idle");
const deadlockTopic = makeTopic("deadlock-topic", "deadlock");
const topics = [
  runningTopic,
  plannedTopic,
  idleTopic,
  otherIdleTopic,
  deadlockTopic,
];

function transcriptTurns(count: number) {
  return Array.from({ length: count }, (_, index) =>
    makeTurn(
      index + 1,
      `### **主题 ${index + 1}**\n\n第 ${index + 1} 轮正文`,
    ),
  );
}

describe("@partition inspector interactions", () => {
  beforeEach(() => {
    resetDashboardStoreForTests();
    apiMocks.clearDeadlock.mockReset().mockResolvedValue({
      ok: true,
      topic: "deadlock-topic",
      cleared: true,
      markerRemoved: true,
      message: "已解除死锁",
    });
    apiMocks.clearDeadlocks.mockReset();
    apiMocks.killChild.mockReset();
    apiMocks.stopRound.mockReset().mockResolvedValue({
      ok: true,
      message: "已发送停止信号",
    });
    mocks.reload.mockClear();
    mocks.detail = makeDetail(runningTopic, [
      makeRound("001-codex.log", 1),
      makeRound("002-codex.log", 2),
    ]);
    mocks.log = {
      file: "002-codex.log",
      offset: 100,
      events: [{ seq: 1, kind: "text", title: "event" }],
      rawText: "",
      sequenceGap: false,
      awaitingSnapshot: false,
    };
  });

  it("preserves a manually selected historical log when rounds refresh", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <Inspector
        topics={topics}
        selectedTopic="running-topic"
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );
    const select = screen.getByRole("combobox", { name: "选择轮次日志" });
    await user.selectOptions(select, "001-codex.log");

    mocks.detail = makeDetail(runningTopic, [
      makeRound("002-codex.log", 2),
      makeRound("001-codex.log", 1),
    ]);
    rerender(
      <Inspector
        topics={topics}
        selectedTopic="running-topic"
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(
        screen.getByRole("combobox", { name: "选择轮次日志" }),
      ).toHaveValue("001-codex.log");
    });
  });

  it("pauses auto-scroll when the user moves upward and resumes from the bottom button", async () => {
    const { container } = render(
      <Inspector
        topics={topics}
        selectedTopic="running-topic"
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );
    const stream = container.querySelector(".log-stream") as HTMLElement;
    Object.defineProperties(stream, {
      scrollHeight: { value: 1000, configurable: true },
      clientHeight: { value: 200, configurable: true },
      scrollTop: { value: 0, writable: true, configurable: true },
    });
    fireEvent.scroll(stream);
    expect(screen.getByRole("button", { name: "回到底部" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "回到底部" }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "回到底部" })).not.toBeInTheDocument();
    });
  });

  it("chooses the default tab by status but preserves a manual tab within the same topic", async () => {
    const user = userEvent.setup();
    const props = {
      topics,
      selectedTopic: "running-topic",
      onSelect: vi.fn(),
      onRefresh: vi.fn(),
      onCollapse: vi.fn(),
    };
    const { rerender } = render(<Inspector {...props} />);
    expect(screen.getByRole("tab", { name: /Live/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    await user.click(screen.getByRole("tab", { name: /Branches/ }));
    mocks.detail = makeDetail(runningTopic, [makeRound("002-codex.log", 2)]);
    rerender(<Inspector {...props} />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Branches/ })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    });

    mocks.detail = makeDetail(plannedTopic, [], {
      plan: { raw: "# plan", nodes: [], decisions: [] },
    });
    rerender(<Inspector {...props} selectedTopic="planned-topic" />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Plan/ })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    });

    mocks.detail = makeDetail(idleTopic);
    rerender(<Inspector {...props} selectedTopic="idle-topic" />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Transcript/ })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    });
  });

  it("defaults to the latest two transcript turns and supports preview and all-state controls", async () => {
    const user = userEvent.setup();
    mocks.detail = makeDetail(idleTopic, [], {
      turns: transcriptTurns(4),
    });
    const { container } = render(
      <Inspector
        topics={topics}
        selectedTopic="idle-topic"
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );
    const cards = [
      ...container.querySelectorAll<HTMLElement>("[data-turn-card]"),
    ];
    expect(cards).toHaveLength(4);
    expect(cards.map((card) => card.dataset.expanded)).toEqual([
      "false",
      "false",
      "true",
      "true",
    ]);
    expect(
      within(cards[0]).getByText("主题 1"),
    ).toHaveClass("turn-preview");

    await user.click(
      within(cards[0]).getByRole("button", { name: "展开第 #1 轮" }),
    );
    expect(cards[0]).toHaveAttribute("data-expanded", "true");
    expect(cards[0].querySelector("pre")).toHaveTextContent("第 1 轮正文");

    await user.click(screen.getByRole("button", { name: "全部折叠" }));
    expect(cards.map((card) => card.dataset.expanded)).toEqual([
      "false",
      "false",
      "false",
      "false",
    ]);

    await user.click(screen.getByRole("button", { name: "全部展开" }));
    expect(cards.map((card) => card.dataset.expanded)).toEqual([
      "true",
      "true",
      "true",
      "true",
    ]);
  });

  it("preserves manual transcript choices while appending a new expanded turn", async () => {
    const user = userEvent.setup();
    const props = {
      topics,
      selectedTopic: "idle-topic",
      onSelect: vi.fn(),
      onRefresh: vi.fn(),
      onCollapse: vi.fn(),
    };
    mocks.detail = makeDetail(idleTopic, [], {
      turns: transcriptTurns(3),
    });
    const { container, rerender } = render(<Inspector {...props} />);
    const thirdCard = container.querySelector<HTMLElement>(
      '[data-turn-card][data-turn-index="3"]',
    );
    expect(thirdCard).not.toBeNull();
    await user.click(
      within(thirdCard!).getByRole("button", { name: "折叠第 #3 轮" }),
    );
    expect(thirdCard).toHaveAttribute("data-expanded", "false");

    mocks.detail = makeDetail(idleTopic, [], {
      turns: transcriptTurns(4),
    });
    rerender(<Inspector {...props} />);
    await waitFor(() => {
      const cards = [
        ...container.querySelectorAll<HTMLElement>("[data-turn-card]"),
      ];
      expect(cards.map((card) => card.dataset.expanded)).toEqual([
        "false",
        "true",
        "false",
        "true",
      ]);
    });
  });

  it("resets transcript defaults only when the selected topic changes", async () => {
    const user = userEvent.setup();
    const props = {
      topics,
      selectedTopic: "idle-topic",
      onSelect: vi.fn(),
      onRefresh: vi.fn(),
      onCollapse: vi.fn(),
    };
    mocks.detail = makeDetail(idleTopic, [], {
      turns: transcriptTurns(3),
    });
    const { container, rerender } = render(<Inspector {...props} />);
    const firstCard = container.querySelector<HTMLElement>(
      '[data-turn-card][data-turn-index="1"]',
    );
    expect(firstCard).toHaveAttribute("data-expanded", "false");
    await user.click(
      within(firstCard!).getByRole("button", { name: "展开第 #1 轮" }),
    );
    expect(firstCard).toHaveAttribute("data-expanded", "true");

    mocks.detail = makeDetail(idleTopic, [], {
      turns: transcriptTurns(3),
    });
    rerender(<Inspector {...props} />);
    await waitFor(() => {
      expect(
        container.querySelector('[data-turn-card][data-turn-index="1"]'),
      ).toHaveAttribute("data-expanded", "true");
    });

    mocks.detail = makeDetail(otherIdleTopic, [], {
      turns: transcriptTurns(3),
    });
    rerender(<Inspector {...props} selectedTopic="other-idle-topic" />);
    await waitFor(() => {
      expect(
        container.querySelector('[data-turn-card][data-turn-index="1"]'),
      ).toHaveAttribute("data-expanded", "false");
    });
  });

  it("folds only long live events to three lines and toggles them individually or in bulk", async () => {
    const user = userEvent.setup();
    mocks.log = {
      file: "002-codex.log",
      offset: 100,
      events: [
        {
          seq: 1,
          kind: "text",
          title: "短事件",
          detail: "短内容",
        },
        {
          seq: 2,
          kind: "thinking",
          title: "长事件",
          detail: "第一行\n第二行\n第三行\n第四行\n第五行",
        },
      ],
      rawText: "",
      sequenceGap: false,
      awaitingSnapshot: false,
    };
    const { container } = render(
      <Inspector
        topics={topics}
        selectedTopic="running-topic"
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );
    const shortEvent = container.querySelector<HTMLElement>(
      '[data-long-event="false"]',
    );
    const longEvent = container.querySelector<HTMLElement>(
      '[data-long-event="true"]',
    );
    expect(shortEvent?.querySelector("[data-live-event-toggle]")).toBeNull();
    expect(longEvent).toHaveAttribute("data-expanded", "false");
    expect(
      longEvent?.querySelector(".log-event-detail"),
    ).toHaveClass("is-collapsed");

    await user.click(
      within(longEvent!).getByRole("button", { name: "展开长事件 2" }),
    );
    expect(longEvent).toHaveAttribute("data-expanded", "true");
    expect(
      within(longEvent!).getByRole("button", { name: "收起长事件 2" }),
    ).toBeVisible();

    await user.click(screen.getByRole("button", { name: "收起长日志" }));
    expect(longEvent).toHaveAttribute("data-expanded", "false");
    await user.click(screen.getByRole("button", { name: "展开长日志" }));
    expect(longEvent).toHaveAttribute("data-expanded", "true");
  });

  it("collapses parsed plan markdown but expands raw-only plans by default", async () => {
    const user = userEvent.setup();
    const parsedPlan = {
      raw: "# 原始计划\nnode-1",
      nodes: [
        {
          node: "node-1",
          task: "实现折叠",
          agent: "codex",
          deps: "—",
          rw: "web",
          status: "done",
        },
      ],
      decisions: [],
    };
    mocks.detail = makeDetail(plannedTopic, [], { plan: parsedPlan });
    const { container, rerender } = render(
      <Inspector
        topics={topics}
        selectedTopic="planned-topic"
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );
    expect(screen.getByRole("tab", { name: /Plan/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const toggle = screen.getByRole("button", { name: /原始 plan.md/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(container.querySelector("[data-plan-raw]")).toBeNull();
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(container.querySelector("[data-plan-raw]")).toHaveTextContent(
      "node-1",
    );
    await user.click(toggle);
    expect(container.querySelector("[data-plan-raw]")).toBeNull();

    mocks.detail = makeDetail(plannedTopic, [], {
      plan: { raw: "# 仅原始计划", nodes: [], decisions: [] },
    });
    rerender(
      <Inspector
        topics={topics}
        selectedTopic="planned-topic"
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /原始 plan.md/ }),
      ).toHaveAttribute("aria-expanded", "true");
      expect(container.querySelector("[data-plan-raw]")).toHaveTextContent(
        "# 仅原始计划",
      );
    });
  });

  it("shows and executes deadlock clearing from the Inspector header", async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    mocks.detail = makeDetail(deadlockTopic);
    render(
      <Inspector
        topics={topics}
        selectedTopic="deadlock-topic"
        onSelect={vi.fn()}
        onRefresh={onRefresh}
        onCollapse={vi.fn()}
      />,
    );
    const clear = screen.getByRole("button", { name: "清理残留锁" });
    expect(clear).toHaveAttribute("data-inspector-action", "clear-deadlock");
    expect(
      screen.queryByRole("button", { name: "停轮" }),
    ).not.toBeInTheDocument();

    await user.click(clear);
    const dialog = screen.getByRole("dialog", { name: "清理残留锁" });
    expect(dialog).toHaveTextContent("历史数据全部保留");
    await user.click(
      within(dialog).getByRole("button", { name: "确认清理" }),
    );
    await waitFor(() => {
      expect(apiMocks.clearDeadlock).toHaveBeenCalledWith("deadlock-topic");
      expect(onRefresh).toHaveBeenCalledTimes(1);
      expect(mocks.reload).toHaveBeenCalled();
    });
  });

  it("renders read-only peerState and worktreeBranch badges in the header", () => {
    const worktreeTopic = makeTopic("feature-ready-topic", "idle", {
      peerState: "needs_you",
      worktreeBranch: "peer/feature-ready.b1",
      worktreePath: "/tmp/worktrees/feature-ready",
      project: "peer-dashboard",
      goal: "交付共享看板",
    });
    mocks.detail = makeDetail(worktreeTopic);
    render(
      <Inspector
        topics={[...topics, worktreeTopic]}
        selectedTopic="feature-ready-topic"
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );

    expect(screen.getByText(/needs_you/)).toHaveTextContent("需要你");
    expect(screen.getByText(/worktree peer\/feature-ready\.b1/)).toBeVisible();
  });

  it("renders shared board entries with seq, from, kind and text", () => {
    mocks.detail = makeDetail(idleTopic, [], {
      boardEntries: [
        {
          seq: 1,
          time: "2026-12-21 19:50:00 CST",
          from: "claude",
          topic: "idle-topic",
          kind: "note",
          text: "第一版接口已完成",
        },
        {
          seq: 2,
          time: "2026-12-21 19:52:00 CST",
          from: "codex",
          topic: "idle-topic",
          kind: "status",
          text: "等待前端联调",
        },
      ],
    });
    render(
      <Inspector
        topics={topics}
        selectedTopic="idle-topic"
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );

    const board = screen.getByRole("region", { name: "共享看板（board）" });
    expect(board.querySelectorAll("[data-board-entry]")).toHaveLength(2);
    expect(within(board).getByText("#1")).toBeVisible();
    expect(within(board).getByText("claude")).toBeVisible();
    expect(within(board).getByText("note")).toBeVisible();
    expect(within(board).getByText("第一版接口已完成")).toBeVisible();
    expect(within(board).getByText("#2")).toBeVisible();
    expect(within(board).getByText("codex")).toBeVisible();
    expect(within(board).getByText("status")).toBeVisible();
    expect(within(board).getByText("等待前端联调")).toBeVisible();
  });

  it("omits the board section and peer badges when optional fields are absent or empty", () => {
    render(
      <Inspector
        topics={topics}
        selectedTopic="running-topic"
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );

    expect(
      screen.queryByRole("region", { name: "共享看板（board）" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/worktree/)).not.toBeInTheDocument();
    expect(screen.queryByText(/needs_you|verified|closed/)).not.toBeInTheDocument();
    expect(screen.getByText("event")).toBeVisible();
  });

  it("does not render the board section when boardEntries is empty", () => {
    mocks.detail = makeDetail(idleTopic, [], { boardEntries: [] });
    render(
      <Inspector
        topics={topics}
        selectedTopic="idle-topic"
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );

    expect(
      screen.queryByRole("region", { name: "共享看板（board）" }),
    ).not.toBeInTheDocument();
  });

  it("keeps Live, Plan and Branches clean without hijacking their top with BoardSection", async () => {
    const user = userEvent.setup();
    mocks.detail = makeDetail(idleTopic, [], {
      turns: [
        {
          index: 1,
          timestamp: "2026-12-22 17:00:00 CST",
          who: "agy → claude",
          body: "第一轮真实对话正文",
        },
      ],
      boardEntries: [
        {
          seq: 1,
          time: "2026-12-22 17:00:00 CST",
          from: "claude",
          topic: "idle-topic",
          kind: "note",
          text: "黑板附注内容",
        },
      ],
    });

    render(
      <Inspector
        topics={topics}
        selectedTopic="idle-topic"
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );

    // Transcript tab shows actual turn first, with board below
    expect(screen.getByText("第一轮真实对话正文")).toBeVisible();
    expect(
      screen.getByRole("region", { name: "共享看板（board）" }),
    ).toBeVisible();

    // Switching to Live / Plan / Branches must NOT show BoardSection
    await user.click(screen.getByRole("tab", { name: /Live/ }));
    expect(
      screen.queryByRole("region", { name: "共享看板（board）" }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: /Plan/ }));
    expect(
      screen.queryByRole("region", { name: "共享看板（board）" }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: /Branches/ }));
    expect(
      screen.queryByRole("region", { name: "共享看板（board）" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("lineage")).toBeVisible();
  });

  it("resets a drilled pane back to its detail tab when re-drilled via drillNonce or depth change", async () => {
    const user = userEvent.setup();
    const branchTopic = makeTopic("root.b1", "idle", { parent: "root" });
    mocks.detail = makeDetail(branchTopic, [], {
      turns: [
        {
          index: 1,
          who: "claude",
          timestamp: "2026-12-22 17:00:00 CST",
          body: "分支正文输出",
        },
      ],
    });
    const allTopics = [makeTopic("root", "idle", { branches: ["root.b1"] }), branchTopic];
    const { rerender } = render(
      <Inspector
        topics={allTopics}
        selectedTopic="root.b1"
        parentPaneTopic="root"
        paneRole="drilled"
        paneDepth={1}
        drillNonce={1}
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );

    expect(screen.getByRole("tab", { name: /Transcript/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    // User manually switches drilled pane to Flow tab
    await user.click(screen.getByRole("tab", { name: /编排/ }));
    expect(screen.getByRole("tab", { name: /编排/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    // Clicking the same node again increments drillNonce and brings the drilled pane back to detail view
    rerender(
      <Inspector
        topics={allTopics}
        selectedTopic="root.b1"
        parentPaneTopic="root"
        paneRole="drilled"
        paneDepth={1}
        drillNonce={2}
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );
    expect(screen.getByRole("tab", { name: /Transcript/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("remembers each route layer's active tab and restores it when navigating back", async () => {
    const user = userEvent.setup();
    const rootTopic = makeTopic("root", "idle", { branches: ["root.b1"], hasBoard: true });
    const branchTopic = makeTopic("root.b1", "idle", { parent: "root" });
    const allTopics = [rootTopic, branchTopic];
    mocks.detail = makeDetail(rootTopic, [], {
      turns: [
        {
          index: 1,
          who: "claude",
          timestamp: "2026-12-22 17:00:00 CST",
          body: "对话内容",
        },
      ],
    });

    const { rerender } = render(
      <Inspector
        topics={allTopics}
        selectedTopic="root"
        paneRole="primary"
        paneDepth={0}
        navTransition={{ seq: 1, kind: "reset" }}
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );

    // Layer 0 starts on 编排, user manually switches to Branches
    await user.click(screen.getByRole("tab", { name: /Branches/ }));
    expect(screen.getByRole("tab", { name: /Branches/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    // Drill forward into Layer 1 (root.b1) -> opens Transcript
    mocks.detail = makeDetail(branchTopic, [], {
      turns: [
        {
          index: 1,
          who: "claude",
          timestamp: "2026-12-22 17:01:00 CST",
          body: "分支内容",
        },
      ],
    });
    rerender(
      <Inspector
        topics={allTopics}
        selectedTopic="root.b1"
        parentPaneTopic="root"
        paneRole="drilled"
        paneDepth={1}
        navTransition={{ seq: 2, kind: "push" }}
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );
    expect(screen.getByRole("tab", { name: /Transcript/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    // Navigate back to Layer 0 with kind: "restore" -> restores Branches automatically
    mocks.detail = makeDetail(rootTopic, [], {
      turns: [
        {
          index: 1,
          who: "claude",
          timestamp: "2026-12-22 17:00:00 CST",
          body: "对话内容",
        },
      ],
    });
    rerender(
      <Inspector
        topics={allTopics}
        selectedTopic="root"
        paneRole="primary"
        paneDepth={0}
        navTransition={{ seq: 3, kind: "restore" }}
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );
    expect(screen.getByRole("tab", { name: /Branches/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("displays AI human title and summary in Inspector header and supports manual re-summarize", async () => {
    const user = userEvent.setup();
    apiMocks.ensureTopicSummaries.mockReset().mockResolvedValue({
      ok: true,
      enabled: true,
      queued: ["claude-20261222-153334"],
    });
    const aiTopic = makeTopic("claude-20261222-153334", "idle", {
      displayTitle: "Peer Dashboard 重构与无极路由",
      displaySummary: "完成单抽屉无极路由重构并推送至 origin/main。",
      summarySource: "ai",
      summaryModel: "group/deepseek1214[1m]",
    });
    mocks.detail = makeDetail(aiTopic, [], { turns: [] });

    const { container } = render(
      <Inspector
        topics={[aiTopic]}
        selectedTopic="claude-20261222-153334"
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );

    expect(
      container.querySelector('[data-inspector-topic="claude-20261222-153334"]'),
    ).not.toBeNull();
    expect(
      screen.getByRole("heading", { name: "Peer Dashboard 重构与无极路由" }),
    ).toBeVisible();
    expect(
      screen.getByText("完成单抽屉无极路由重构并推送至 origin/main。"),
    ).toBeVisible();

    await user.click(screen.getByRole("button", { name: "AI 重新总结" }));
    await waitFor(() => {
      expect(apiMocks.ensureTopicSummaries).toHaveBeenCalledWith(
        ["claude-20261222-153334"],
        true,
      );
    });
  });

  it("renders inspector tabs in persisted custom order and reorders cleanly via moveInspectorTab", async () => {
    const user = userEvent.setup();
    const idleTopic = makeTopic("order-topic", "idle");
    mocks.detail = makeDetail(idleTopic);

    const { container } = render(
      <Inspector
        topics={[idleTopic]}
        selectedTopic="order-topic"
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );

    const readOrder = () =>
      [...container.querySelectorAll("[data-inspector-tab]")].map((el) =>
        el.getAttribute("data-inspector-tab"),
      );
    expect(readOrder()).toEqual([
      "live",
      "flow",
      "transcript",
      "plan",
      "branches",
    ]);

    act(() => {
      useDashboardStore.getState().moveInspectorTab("flow", "live");
    });
    expect(readOrder()).toEqual([
      "flow",
      "live",
      "transcript",
      "plan",
      "branches",
    ]);

    // Clicking a reordered tab still switches cleanly
    await user.click(screen.getByRole("tab", { name: /Plan/ }));
    expect(screen.getByRole("tab", { name: /Plan/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("hides amber meta-missing badge on Turn-1 running topics while preserving it on non-running topics", () => {
    const turn1Running = makeTopic("turn1-running", "running", {
      metaMissing: true,
    });
    mocks.detail = makeDetail(turn1Running);
    const { rerender } = render(
      <Inspector
        topics={[turn1Running]}
        selectedTopic="turn1-running"
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );
    expect(screen.queryByText("meta 缺失")).not.toBeInTheDocument();

    const crashedNoMeta = makeTopic("crashed-no-meta", "failed", {
      metaMissing: true,
    });
    mocks.detail = makeDetail(crashedNoMeta);
    rerender(
      <Inspector
        topics={[crashedNoMeta]}
        selectedTopic="crashed-no-meta"
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );
    expect(screen.getByText("meta 缺失")).toBeVisible();
  });

  it("renders global live progress for an anchor parent with active children and drills on child click", async () => {
    const user = userEvent.setup();
    const onDrill = vi.fn();
    const anchorRoot = makeTopic("fork-anchor", "idle", {
      session: "anchor",
      turns: 0,
      displayTitle: "Halo 日志画像异常并行取证",
      branches: ["fork-anchor.b1-audit", "fork-anchor.b2-confirm"],
      hasBoard: true,
      boardSummary: { posts: 2, tasksTotal: 2, tasksDone: 1, converged: false },
    });
    const childA = makeTopic("fork-anchor.b1-audit", "running", {
      parent: "fork-anchor",
      displayTitle: "审计表单报错链路",
    });
    const childB = makeTopic("fork-anchor.b2-confirm", "running", {
      parent: "fork-anchor",
      displayTitle: "confirm 接口取证",
    });
    mocks.detail = makeDetail(anchorRoot, [], {
      boardTasks: [
        { id: 1, title: "抓取异常日志", body: "", status: "proved", result: "done" },
        {
          id: 2,
          title: "定位 confirm 根因",
          body: "",
          status: "open",
          dependsOn: [1],
          result: "",
        },
      ],
      boardEntries: [
        {
          seq: 1,
          time: "18:05",
          from: "b1-audit",
          topic: "fork-anchor.b1-audit",
          kind: "post",
          text: "已定位到表单提交入口",
        },
      ],
    });

    const { container } = render(
      <Inspector
        topics={[anchorRoot, childA, childB]}
        latestEvents={{
          "fork-anchor.b1-audit": {
            seq: 5,
            kind: "thinking",
            title: "thinking",
            detail: "排查表单报错调用栈",
          },
          "fork-anchor.b2-confirm": {
            seq: 8,
            kind: "tool_result",
            title: "tool result",
            detail: "HTTP 403 confirm denied",
          },
        }}
        selectedTopic="fork-anchor"
        onSelect={vi.fn()}
        onDrill={onDrill}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );

    // Defaults to Live tab because descendants are actively running
    expect(screen.getByRole("tab", { name: /Live/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    // Header reflects active children instead of stale idle-only status
    expect(
      container.querySelector("[data-inspector-active-children]"),
    ).toHaveTextContent("2/2 子路运行中");
    // Renders global live progress without the dead empty-log screen
    expect(
      container.querySelector("[data-live-global-progress]"),
    ).toBeInTheDocument();
    expect(screen.queryByText("没有可读取的轮次日志")).not.toBeInTheDocument();
    expect(
      container.querySelector("[data-live-global-headline]"),
    ).toHaveTextContent("2/2 路子 Agent 运行中");
    expect(container.querySelector("[data-live-board-recent]")).toHaveTextContent(
      "已定位到表单提交入口",
    );
    expect(container.querySelector('[data-live-task-deps="1"]')).toHaveTextContent(
      "after #1",
    );

    await user.click(
      container.querySelector(
        '[data-live-family-node="fork-anchor.b1-audit"]',
      ) as HTMLElement,
    );
    expect(onDrill).toHaveBeenCalledWith("fork-anchor.b1-audit");
  });

  it("renders latest progress card with parent quick link on single child Live tab", async () => {
    const user = userEvent.setup();
    const onDrill = vi.fn();
    const parent = makeTopic("main-root", "idle", {
      displayTitle: "主任务根话题",
      branches: ["main-root.b1-worker"],
    });
    const child = makeTopic("main-root.b1-worker", "running", {
      parent: "main-root",
      displayTitle: "子任务执行器",
    });
    mocks.detail = makeDetail(child, [makeRound("001-codex.log", 1)]);
    mocks.log = {
      file: "001-codex.log",
      offset: 200,
      events: [
        {
          seq: 1,
          kind: "tool_use",
          title: "Bash",
          detail: '{"command":"npm test"}',
        },
      ],
      rawText: "",
      sequenceGap: false,
      awaitingSnapshot: false,
    };

    const { container } = render(
      <Inspector
        topics={[parent, child]}
        selectedTopic="main-root.b1-worker"
        onSelect={vi.fn()}
        onDrill={onDrill}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );

    expect(
      container.querySelector("[data-live-latest-progress]"),
    ).toBeInTheDocument();
    expect(
      container.querySelector("[data-live-latest-headline]"),
    ).toHaveTextContent("npm test");

    await user.click(
      container.querySelector('[data-live-parent-link="main-root"]') as HTMLElement,
    );
    expect(onDrill).toHaveBeenCalledWith("main-root");
  });

  it("labels timed-out branches as 超时 (amber) instead of 失败 in Global Live Progress", () => {
    const root = makeTopic("root-to", "idle", {
      branches: ["root-to.b1-slow", "root-to.b2-done"],
    });
    const slow = makeTopic("root-to.b1-slow", "failed", {
      parent: "root-to",
      failureReason: "timeout",
      displayTitle: "前端流重构",
    });
    const done = makeTopic("root-to.b2-done", "idle", {
      parent: "root-to",
      displayTitle: "调研完成",
    });
    mocks.detail = makeDetail(root);
    const { container } = render(
      <Inspector
        topics={[root, slow, done]}
        selectedTopic="root-to"
        onSelect={vi.fn()}
        onDrill={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );
    // Switch to Live tab to inspect Global Live Progress
    fireEvent.click(screen.getByRole("tab", { name: /Live/ }));
    expect(
      container.querySelector("[data-live-global-headline]"),
    ).toHaveTextContent("1 路超时");
    expect(
      container.querySelector('[data-live-family-node="root-to.b1-slow"]'),
    ).toHaveTextContent("超时");
    expect(
      container.querySelector('[data-live-family-node="root-to.b1-slow"]'),
    ).not.toHaveTextContent("失败");
  });

  it("renders topic.model in header metadata with raw title and — when absent", () => {
    const modelTopic = makeTopic("model-topic", "running", {
      agent: "agy",
      model: "gemini-4-neon-high",
    });
    mocks.detail = makeDetail(modelTopic);
    const { container, rerender } = render(
      <Inspector
        topics={[modelTopic]}
        selectedTopic="model-topic"
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );
    const modelMeta = container.querySelector(
      "[data-inspector-model]",
    ) as HTMLElement;
    expect(modelMeta).not.toBeNull();
    expect(modelMeta).toHaveTextContent("gemini-4-neon-high");
    expect(modelMeta).toHaveAttribute("title", "gemini-4-neon-high");
    expect(modelMeta).toHaveAttribute(
      "data-inspector-model",
      "gemini-4-neon-high",
    );

    const plainTopic = makeTopic("plain-topic", "idle");
    mocks.detail = makeDetail(plainTopic);
    rerender(
      <Inspector
        topics={[plainTopic]}
        selectedTopic="plain-topic"
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );
    const blankMeta = container.querySelector(
      "[data-inspector-model]",
    ) as HTMLElement;
    expect(blankMeta).toHaveTextContent("—");
    expect(blankMeta).not.toHaveAttribute("title");
  });

  it("forwards status/turns/latestLogFile as silent refresh signal and tracks new running logs immediately", async () => {
    mocks.detail = makeDetail(runningTopic, [makeRound("001-codex.log", 1)]);
    const props = {
      selectedTopic: "running-topic",
      onSelect: vi.fn(),
      onRefresh: vi.fn(),
      onCollapse: vi.fn(),
    };
    const { rerender } = render(
      <Inspector topics={[runningTopic]} {...props} />,
    );
    expect(mocks.detailHookArgs).toEqual({
      name: "running-topic",
      signal: "running:1:002-codex.log",
    });
    expect(mocks.logStreamArgs.file).toBe("002-codex.log");

    const updated = makeTopic("running-topic", "running", {
      turns: 2,
      running: { ...runningTopic.running!, latestLogFile: "003-codex.log" },
    });
    rerender(<Inspector topics={[updated]} {...props} />);
    expect(mocks.detailHookArgs.signal).toBe("running:2:003-codex.log");
    await waitFor(() => {
      expect(mocks.logStreamArgs.file).toBe("003-codex.log");
    });
  });
});

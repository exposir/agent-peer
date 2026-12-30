import { render, screen, within } from "@testing-library/react";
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

  it("pins cluster positions across live SSE updates so cards never jump", () => {
    const t1 = makeTopic("cluster-a", "running", {
      created: "2026-12-24T16:50:00Z",
      updatedAt: "2026-12-24T16:58:01Z",
    });
    const t2 = makeTopic("cluster-b", "running", {
      created: "2026-12-24T16:52:00Z",
      updatedAt: "2026-12-24T16:58:02Z",
    });
    const t3 = makeTopic("cluster-c", "running", {
      created: "2026-12-24T16:54:00Z",
      updatedAt: "2026-12-24T16:58:03Z",
    });

    const { container, rerender } = render(
      <CanvasView topics={[t1, t2, t3]} latestEvents={{}} onSelect={vi.fn()} />,
    );

    const readPositions = () =>
      [...container.querySelectorAll<HTMLElement>("[data-canvas-cluster]")].map(
        (el) => [
          el.getAttribute("data-canvas-cluster"),
          el.style.left,
          el.style.top,
        ],
      );
    const before = readPositions();

    // Simulate SSE refresh with flipped updatedAt timestamps and reversed order
    rerender(
      <CanvasView
        topics={[
          { ...t3, updatedAt: "2026-12-24T16:59:00Z" },
          { ...t1, updatedAt: "2026-12-24T16:59:59Z" },
          { ...t2, updatedAt: "2026-12-24T16:59:30Z" },
        ]}
        latestEvents={{}}
        onSelect={vi.fn()}
      />,
    );

    expect(readPositions()).toEqual(before);
  });

  it("renders a synthesized Host Agent node for same-scope concurrent peers and selects real topics on click", async () => {
    const user = userEvent.setup();
    const w1 = makeTopic("claude-20261224-171258", "running", {
      cwd: "/repo/meego-all",
      repoName: "meego-all",
      displayTitle: "逆向一",
    });
    const w2 = makeTopic("claude-20261224-171259", "running", {
      cwd: "/repo/meego-all",
      repoName: "meego-all",
      displayTitle: "逆向二",
    });
    const onSelect = vi.fn();
    const onSelectChild = vi.fn();

    const { container } = render(
      <CanvasView
        topics={[w1, w2]}
        scopes={[
          {
            scope: "agy-10de8786-ec8b",
            lastAgent: "claude",
            current: { claude: w2.name },
            topics: [w1.name, w2.name],
          },
        ]}
        latestEvents={{}}
        onSelect={onSelect}
        onSelectChild={onSelectChild}
      />,
    );

    expect(screen.getByText("HOST AGENT")).toBeVisible();
    const hostNode = container.querySelector(
      '[data-canvas-kind="host"]',
    ) as HTMLElement;
    expect(hostNode).toBeTruthy();

    await user.click(hostNode);
    expect(onSelect).toHaveBeenCalledWith("claude-20261224-171258");

    await user.click(screen.getByText("逆向二"));
    expect(onSelect).toHaveBeenCalledWith("claude-20261224-171259");
    expect(onSelectChild).not.toHaveBeenCalled();
  });

  it("does not capture pointer on pointerdown before drag threshold so Chromium native card clicks never get swallowed", async () => {
    const user = userEvent.setup();
    const w1 = makeTopic("card-1", "running", { displayTitle: "卡片一" });
    const w2 = makeTopic("card-2", "running", { displayTitle: "卡片二" });
    const onSelect = vi.fn();

    const { container } = render(
      <CanvasView
        topics={[w1, w2]}
        latestEvents={{}}
        onSelect={onSelect}
      />,
    );
    const stage = container.querySelector("[data-peer-canvas]") as HTMLElement;
    const captureSpy = vi.fn();
    stage.setPointerCapture = captureSpy;

    const card2 = container.querySelector(
      '[data-canvas-node="card-2"]',
    ) as HTMLElement;
    await user.click(card2);

    expect(captureSpy).not.toHaveBeenCalled();
    expect(onSelect).toHaveBeenCalledWith("card-2");
  });

  it("renders a Host Coordinator -> 1 sub-peer pair even for a single-peer host dispatch", async () => {
    const user = userEvent.setup();
    const single = makeTopic("claude-20261224-175206", "running", {
      cwd: "/Users/expo/ai-home",
      repoName: "ai-home",
      displayTitle: "只读校验《黑客与画家》页面",
    });
    const onSelect = vi.fn();
    const { container } = render(
      <CanvasView
        topics={[single]}
        scopes={[
          {
            scope: "85e33496-70e9-4a3b-b1ab-92fcdee4f433",
            lastAgent: "claude",
            current: { claude: single.name },
            topics: [single.name],
          },
        ]}
        latestEvents={{}}
        onSelect={onSelect}
      />,
    );

    expect(screen.getByText("HOST AGENT")).toBeVisible();
    expect(screen.getByText(/主 \+ 1 子任务/)).toBeVisible();
    expect(screen.getByText("只读校验《黑客与画家》页面")).toBeVisible();

    await user.click(container.querySelector('[data-canvas-kind="host"]') as HTMLElement);
    expect(onSelect).toHaveBeenCalledWith("claude-20261224-175206");
  });

  it("shows executing solo topics in active canvas even under orchestrated scope", () => {
    useDashboardStore.getState().setBoardScope("orchestrated");
    const solo = makeTopic("claude-20261224-181500", "running", {
      cwd: "/work/repo",
      repoName: "repo",
      displayTitle: "单节点 say 运行",
    });
    const { container } = render(
      <CanvasView
        topics={[solo]}
        scopes={[
          {
            scope: "agy-solo-run",
            lastAgent: "claude",
            current: { claude: solo.name },
            topics: [solo.name],
          },
        ]}
        latestEvents={{}}
        onSelect={vi.fn()}
      />,
    );

    expect(screen.getByText("1 节点运行中")).toBeVisible();
    expect(
      container.querySelector(`[data-canvas-node="${solo.name}"]`),
    ).toBeTruthy();
    const stage = container.querySelector("[data-peer-canvas]") as HTMLElement;
    expect(stage.getAttribute("data-canvas-running-clusters")).toBe("1");
    expect(stage.getAttribute("data-canvas-active-tone")).toBe("running");
    expect(
      screen.getByRole("button", { name: /实时运行/ }),
    ).toHaveAttribute("data-canvas-active-tone", "running");
  });

  it("renders SHARED BOARD badge from converged/pending/none tri-state instead of only boolean", () => {
    const convergedView = render(
      <CanvasView
        topics={[
          makeTopic("board-ok-root", "running", {
            branches: ["board-ok-root.b1"],
            hasBoard: true,
            boardSummary: {
              posts: 4,
              tasksTotal: 2,
              tasksDone: 2,
              converged: true,
              convergeState: "converged",
            },
          }),
          makeTopic("board-ok-root.b1", "running", {
            parent: "board-ok-root",
          }),
        ]}
        latestEvents={{}}
        onSelect={vi.fn()}
      />,
    );
    const convergedBoard = convergedView.container.querySelector(
      '[data-canvas-node="board:board-ok-root"]',
    ) as HTMLElement;
    expect(within(convergedBoard).getByText("已收敛")).toBeVisible();
    convergedView.unmount();

    const activeView = render(
      <CanvasView
        topics={[
          makeTopic("board-active-root", "running", {
            branches: ["board-active-root.b1"],
            hasBoard: true,
            boardSummary: {
              posts: 3,
              tasksTotal: 2,
              tasksDone: 1,
              converged: false,
              convergeState: "pending",
            },
          }),
          makeTopic("board-active-root.b1", "running", {
            parent: "board-active-root",
          }),
        ]}
        latestEvents={{}}
        onSelect={vi.fn()}
      />,
    );
    const activeBoard = activeView.container.querySelector(
      '[data-canvas-node="board:board-active-root"]',
    ) as HTMLElement;
    expect(within(activeBoard).getByText("协作中")).toBeVisible();
    activeView.unmount();

    useDashboardStore.getState().setCanvasMode("recent");
    const archivedView = render(
      <CanvasView
        topics={[
          makeTopic("board-idle-root", "idle", {
            branches: ["board-idle-root.b1"],
            hasBoard: true,
            boardSummary: {
              posts: 32,
              tasksTotal: 0,
              tasksDone: 0,
              converged: false,
              convergeState: "none",
            },
          }),
          makeTopic("board-idle-root.b1", "idle", {
            parent: "board-idle-root",
          }),
        ]}
        latestEvents={{}}
        onSelect={vi.fn()}
      />,
    );
    const archivedBoard = archivedView.container.querySelector(
      '[data-canvas-node="board:board-idle-root"]',
    ) as HTMLElement;
    expect(within(archivedBoard).getByText("已归档")).toBeVisible();
  });

  it("labels pending unmerged branches as 待合入 instead of a green running pill", () => {
    const root = makeTopic("merge-pending", "idle", {
      branches: ["merge-pending.b1"],
      displayTitle: "待合入主线",
    });
    const branch = makeTopic("merge-pending.b1", "unmerged", {
      parent: "merge-pending",
      displayTitle: "待合入分支",
    });
    const { container } = render(
      <CanvasView
        topics={[root, branch]}
        latestEvents={{}}
        onSelect={vi.fn()}
      />,
    );

    const activeBtn = screen.getByRole("button", { name: /待合入/ });
    expect(activeBtn).toHaveAttribute("data-canvas-active-tone", "pending");
    expect(activeBtn.textContent).not.toContain("实时运行");
    expect(screen.queryByText("实时运行")).toBeNull();
    expect(screen.getByText("1 组待合入 · 0 节点运行中")).toBeVisible();
    const stage = container.querySelector("[data-peer-canvas]") as HTMLElement;
    expect(stage.getAttribute("data-canvas-running-clusters")).toBe("0");
    expect(stage.getAttribute("data-canvas-pending-clusters")).toBe("1");
  });
  it("renders staged columns, sandbox zones, board task DAG cards, chips and peer arcs", async () => {
    useDashboardStore.getState().setCanvasHideCompleted(false);
    const user = userEvent.setup();
    const tasks = [
      {
        id: 1,
        title: "采集模块骨架",
        status: "done",
        owner: "dag-root.b1",
      },
      {
        id: 2,
        title: "接入任务 DAG",
        status: "claimed",
        owner: "dag-root.b5",
        dependsOn: [1],
      },
    ];
    const topics = [
      makeTopic("dag-root", "running", {
        displayTitle: "编排画布主任务",
        branches: [
          "dag-root.b1",
          "dag-root.b2",
          "dag-root.b3",
          "dag-root.b4",
          "dag-root.b5",
        ],
        hasBoard: true,
        boardSummary: {
          posts: 6,
          tasksTotal: 2,
          tasksDone: 1,
          converged: false,
          convergeState: "pending",
          tasks,
          peerLinks: [
            {
              fromTopic: "dag-root.b1",
              toTopic: "dag-root.b2",
              kind: "review",
              count: 2,
            },
          ],
        },
      }),
      makeTopic("dag-root.b1", "running", {
        parent: "dag-root",
        created: "2026-12-24T10:00:00Z",
        sandboxMode: "worktree",
        turns: 1,
      }),
      makeTopic("dag-root.b2", "running", {
        parent: "dag-root",
        created: "2026-12-24T10:00:00Z",
        sandboxMode: "worktree",
        turns: 2,
      }),
      makeTopic("dag-root.b3", "running", {
        parent: "dag-root",
        created: "2026-12-24T10:00:00Z",
        sandboxMode: "readonly",
      }),
      makeTopic("dag-root.b4", "running", {
        parent: "dag-root",
        created: "2026-12-24T10:00:00Z",
        sandboxMode: "readonly",
      }),
      makeTopic("dag-root.b5", "running", {
        parent: "dag-root",
        created: "2026-12-24T10:00:00Z",
        sandboxMode: "worktree",
      }),
    ];
    const onSelect = vi.fn();
    const { container } = render(
      <CanvasView
        topics={topics}
        latestEvents={{}}
        onSelect={onSelect}
      />,
    );

    expect(screen.getByText("阶段 1")).toBeVisible();
    expect(screen.getByText("阶段 2")).toBeVisible();
    expect(
      container.querySelectorAll("[data-canvas-stage-header]"),
    ).toHaveLength(2);
    expect(screen.getByText("WORKTREE 隔离写域")).toBeVisible();
    expect(screen.getByText("READONLY 只读域")).toBeVisible();
    expect(
      container.querySelectorAll('[data-canvas-sandbox-zone="worktree"]'),
    ).toHaveLength(1);
    expect(
      container.querySelectorAll('[data-canvas-sandbox-zone="readonly"]'),
    ).toHaveLength(1);

    const taskCards = container.querySelectorAll('[data-canvas-kind="task"]');
    expect(taskCards).toHaveLength(2);
    expect(screen.getByText("T#1")).toBeVisible();
    expect(screen.getByText("T#2")).toBeVisible();
    const taskTwo = container.querySelector(
      '[data-canvas-node="task:dag-root:2"]',
    ) as HTMLElement;
    expect(taskTwo.getAttribute("data-canvas-task-status")).toBe("claimed");
    expect(within(taskTwo).getByText("接入任务 DAG")).toBeVisible();
    expect(within(taskTwo).getByText("b5")).toBeVisible();
    expect(within(taskTwo).getByText("deps #1")).toBeVisible();

    expect(
      container.querySelectorAll('[data-canvas-edge-kind="task-dep"]'),
    ).toHaveLength(1);
    expect(
      container.querySelectorAll('[data-canvas-edge-kind="task-owner"]'),
    ).toHaveLength(2);
    const peerArc = container.querySelector(
      '[data-canvas-edge-kind="peer-arc"]',
    ) as SVGPathElement;
    expect(peerArc).toBeTruthy();
    expect(screen.getByText("review · 2")).toBeVisible();

    const b2Card = container.querySelector(
      '[data-canvas-node="dag-root.b2"]',
    ) as HTMLElement;
    expect(within(b2Card).getByText("WORKTREE")).toBeVisible();
    expect(within(b2Card).getByText("R2")).toBeVisible();
    const b3Card = container.querySelector(
      '[data-canvas-node="dag-root.b3"]',
    ) as HTMLElement;
    expect(within(b3Card).getByText("READONLY")).toBeVisible();

    await user.click(taskTwo);
    expect(onSelect).toHaveBeenCalledWith("dag-root");
  });

  it("switches between 空间拓扑 and 时序泳道 views from the top toolbar", async () => {
    const user = userEvent.setup();
    const topics = [
      makeTopic("swim-root", "running", {
        displayTitle: "双视图主任务",
        branches: ["swim-root.b1", "swim-root.b2"],
        created: "2026-12-24T10:00:00Z",
      }),
      makeTopic("swim-root.b1", "running", {
        parent: "swim-root",
        created: "2026-12-24T10:00:00Z",
        sandboxMode: "worktree",
      }),
      makeTopic("swim-root.b2", "running", {
        parent: "swim-root",
        created: "2026-12-24T10:05:00Z",
        sandboxMode: "readonly",
      }),
    ];
    const { container } = render(
      <CanvasView topics={topics} latestEvents={{}} onSelect={vi.fn()} />,
    );

    const stage = container.querySelector("[data-peer-canvas]") as HTMLElement;
    expect(stage.getAttribute("data-canvas-visual-mode")).toBe("dag");
    expect(container.querySelector("[data-canvas-swimlane]")).toBeNull();
    expect(
      container.querySelectorAll("[data-canvas-stage-header]"),
    ).toHaveLength(0);
    expect(
      screen.getByRole("button", { name: /空间拓扑/ }),
    ).toBeTruthy();

    await user.click(
      screen.getByRole("button", { name: /时序泳道/ }),
    );
    expect(useDashboardStore.getState().canvasVisualMode).toBe("swimlane");
    expect(stage.getAttribute("data-canvas-visual-mode")).toBe("swimlane");
    expect(container.querySelector("[data-canvas-swimlane]")).toBeTruthy();
    const roles = [
      ...container.querySelectorAll<HTMLElement>("[data-canvas-lane-role]"),
    ].map((el) => el.getAttribute("data-canvas-lane-role"));
    expect(roles).toEqual(["ROOT", "WORKTREE", "READONLY"]);
    expect(
      container.querySelectorAll("[data-canvas-stage-header]"),
    ).toHaveLength(2);
    expect(
      container.querySelectorAll("[data-canvas-swimlane-node]"),
    ).toHaveLength(3);
    const laneRoot = container.querySelector(
      '[data-canvas-node="swim-root"]',
    ) as HTMLElement;
    const laneB1 = container.querySelector(
      '[data-canvas-node="swim-root.b1"]',
    ) as HTMLElement;
    const laneB2 = container.querySelector(
      '[data-canvas-node="swim-root.b2"]',
    ) as HTMLElement;
    expect(parseFloat(laneB1.style.left)).toBe(
      parseFloat(laneRoot.style.left),
    );
    expect(parseFloat(laneB2.style.left)).toBeGreaterThan(
      parseFloat(laneB1.style.left),
    );

    await user.click(screen.getByRole("button", { name: /空间拓扑/ }));
    expect(useDashboardStore.getState().canvasVisualMode).toBe("dag");
    expect(container.querySelector("[data-canvas-swimlane]")).toBeNull();
    expect(
      container.querySelector('[data-canvas-node="swim-root.b2"]'),
    ).toBeTruthy();
  });

  it("expands multi-round swimlane nodes into R1/R2 blocks with lifeline edges and opens the topic inspector", async () => {
    useDashboardStore.getState().setCanvasVisualMode("swimlane");
    const user = userEvent.setup();
    const t0 = Date.parse("2026-12-24T10:00:00Z");
    const topics = [
      makeTopic("multi-root", "running", {
        displayTitle: "多轮泳道主任务",
        branches: ["multi-root.b1"],
        created: "2026-12-24T10:00:00Z",
        turns: 1,
        roundTimes: [{ round: 1, mtimeMs: t0 }],
      }),
      makeTopic("multi-root.b1", "running", {
        parent: "multi-root",
        displayTitle: "多轮子任务",
        created: "2026-12-24T10:00:00Z",
        sandboxMode: "worktree",
        turns: 2,
        roundTimes: [
          { round: 1, mtimeMs: t0 },
          { round: 2, mtimeMs: t0 + 60_000 },
        ],
      }),
    ];
    const onSelect = vi.fn();
    const onSelectChild = vi.fn();
    const { container } = render(
      <CanvasView
        topics={topics}
        latestEvents={{}}
        onSelect={onSelect}
        onSelectChild={onSelectChild}
      />,
    );

    const r1 = container.querySelector(
      '[data-canvas-node="multi-root.b1#r1"]',
    ) as HTMLElement;
    const r2 = container.querySelector(
      '[data-canvas-node="multi-root.b1#r2"]',
    ) as HTMLElement;
    expect(r1).toBeTruthy();
    expect(r2).toBeTruthy();
    expect(within(r1).getByText("R1")).toBeVisible();
    expect(within(r2).getByText("R2")).toBeVisible();
    expect(parseFloat(r2.style.left)).toBeGreaterThan(
      parseFloat(r1.style.left),
    );
    expect(
      container.querySelectorAll('[data-canvas-edge-kind="lifeline"]'),
    ).toHaveLength(1);
    expect(
      container.querySelectorAll('[data-canvas-edge-kind="dispatch"]'),
    ).toHaveLength(1);

    await user.click(r2);
    expect(onSelectChild).toHaveBeenCalledWith(
      "multi-root",
      "multi-root.b1",
      ["multi-root", "multi-root.b1"],
    );
  });

  it("hides completed branches and terminal tasks by default and refits when toggled from the toolbar", async () => {
    const user = userEvent.setup();
    const tasks = [
      { id: 1, title: "已完成任务", status: "done", owner: "ui-hide.b1" },
      { id: 2, title: "进行中任务", status: "claimed", owner: "ui-hide.b1" },
    ];
    const topics = [
      makeTopic("ui-hide", "running", {
        displayTitle: "隐藏已完成测试",
        branches: ["ui-hide.b1", "ui-hide.b2", "ui-hide.b3"],
        hasBoard: true,
        boardSummary: {
          posts: 4,
          tasksTotal: 2,
          tasksDone: 1,
          converged: false,
          convergeState: "pending",
          tasks,
          peerLinks: [
            {
              fromTopic: "ui-hide.b2",
              toTopic: "ui-hide.b1",
              kind: "review",
              count: 1,
            },
          ],
        },
      }),
      makeTopic("ui-hide.b1", "running", {
        parent: "ui-hide",
        created: "2026-12-24T10:00:00Z",
      }),
      makeTopic("ui-hide.b2", "merged", {
        parent: "ui-hide",
        merged: "2026-12-24T10:05:00Z",
        created: "2026-12-24T10:00:00Z",
      }),
      makeTopic("ui-hide.b3", "idle", {
        parent: "ui-hide",
        created: "2026-12-24T10:00:00Z",
      }),
    ];
    const { container } = render(
      <CanvasView topics={topics} latestEvents={{}} onSelect={vi.fn()} />,
    );

    expect(useDashboardStore.getState().canvasHideCompleted).toBe(true);
    const toggle = container.querySelector(
      "[data-canvas-hide-completed]",
    ) as HTMLButtonElement;
    expect(toggle).toBeTruthy();
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(toggle.textContent).toContain("已藏 2 个已完成");
    const stage = container.querySelector("[data-peer-canvas]") as HTMLElement;
    expect(stage.getAttribute("data-canvas-hidden-branches")).toBe("2");
    expect(stage.getAttribute("data-canvas-hideable-branches")).toBe("2");

    expect(
      container.querySelector('[data-canvas-node="ui-hide.b1"]'),
    ).toBeTruthy();
    expect(
      container.querySelector('[data-canvas-node="ui-hide.b2"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-canvas-node="ui-hide.b3"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-canvas-node="task:ui-hide:1"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-canvas-node="task:ui-hide:2"]'),
    ).toBeTruthy();
    expect(
      container.querySelector('[data-canvas-edge-kind="peer-arc"]'),
    ).toBeNull();

    const board = container.querySelector(
      '[data-canvas-node="board:ui-hide"]',
    ) as HTMLElement;
    expect(board).toBeTruthy();
    expect(within(board).getByText("协作中")).toBeVisible();
    expect(board.textContent).toContain("1/2");
    const clusterMeta = container.querySelector(
      '[data-canvas-cluster="ui-hide"] .canvas-cluster-meta',
    ) as HTMLElement;
    expect(clusterMeta.textContent).toContain("2 节点");
    expect(clusterMeta.textContent).toContain("已藏 2");

    const world = container.querySelector(".canvas-world") as HTMLElement;
    const transformBefore = world.style.transform;
    await user.click(toggle);
    expect(useDashboardStore.getState().canvasHideCompleted).toBe(false);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.textContent).toContain("隐藏已完成 · 2");
    expect(
      container.querySelector('[data-canvas-node="ui-hide.b2"]'),
    ).toBeTruthy();
    expect(
      container.querySelector('[data-canvas-node="ui-hide.b3"]'),
    ).toBeTruthy();
    expect(
      container.querySelector('[data-canvas-node="task:ui-hide:1"]'),
    ).toBeTruthy();
    expect(
      container.querySelector('[data-canvas-edge-kind="peer-arc"]'),
    ).toBeTruthy();
    expect(clusterMeta.textContent).toContain("4 节点");
    expect(clusterMeta.textContent).not.toContain("已藏");
    expect(world.style.transform).not.toBe(transformBefore);
  });

  it("keeps the selected completed branch visible while siblings stay hidden", () => {
    useDashboardStore.getState().setSelectedTopic("keep-ui.b2");
    const topics = [
      makeTopic("keep-ui", "running", {
        branches: ["keep-ui.b1", "keep-ui.b2", "keep-ui.b3"],
      }),
      makeTopic("keep-ui.b1", "running", { parent: "keep-ui" }),
      makeTopic("keep-ui.b2", "merged", {
        parent: "keep-ui",
        merged: "2026-12-24T10:05:00Z",
      }),
      makeTopic("keep-ui.b3", "merged", {
        parent: "keep-ui",
        merged: "2026-12-24T10:06:00Z",
      }),
    ];
    const { container } = render(
      <CanvasView topics={topics} latestEvents={{}} onSelect={vi.fn()} />,
    );
    expect(
      container.querySelector('[data-canvas-node="keep-ui.b2"]'),
    ).toBeTruthy();
    expect(
      container.querySelector('[data-canvas-node="keep-ui.b3"]'),
    ).toBeNull();
    const toggle = container.querySelector(
      "[data-canvas-hide-completed]",
    ) as HTMLButtonElement;
    expect(toggle.textContent).toContain("已藏 1 个已完成");
  });

  it("shows topic model on canvas nodes and swimlane headers with full raw title", async () => {
    const user = userEvent.setup();
    const root = makeTopic("model-root", "running", {
      agent: "agy",
      model: "gemini-4-neon-high",
      displayTitle: "模型主任务",
      branches: ["model-root.b1"],
    });
    const child = makeTopic("model-root.b1", "running", {
      parent: "model-root",
      agent: "claude",
      model: "group/claude-opus-5-5",
      displayTitle: "模型子任务",
    });
    const { container } = render(
      <CanvasView
        topics={[root, child]}
        latestEvents={{}}
        onSelect={vi.fn()}
      />,
    );

    const rootCard = container.querySelector(
      '[data-canvas-node="model-root"]',
    ) as HTMLElement;
    const rootAgentEl = rootCard.querySelector(".canvas-node-agent");
    expect(
      within(rootCard).getByText("agy · gemini-4-neon-high"),
    ).toBeVisible();
    expect(rootAgentEl).toHaveAttribute(
      "title",
      "agy · gemini-4-neon-high",
    );
    // Dedicated identity row outside .canvas-node-head prevents overlapping mode/round chips
    expect(rootCard.querySelector(".canvas-node-head .canvas-node-agent")).toBeNull();
    const childCard = container.querySelector(
      '[data-canvas-node="model-root.b1"]',
    ) as HTMLElement;
    expect(
      within(childCard).getByText("claude · claude-opus-5-5"),
    ).toBeVisible();
    expect(childCard.querySelector(".canvas-node-agent")).toHaveAttribute(
      "title",
      "claude · group/claude-opus-5-5",
    );
    expect(childCard.querySelector(".canvas-node-head .canvas-node-agent")).toBeNull();

    await user.click(screen.getByRole("button", { name: /时序泳道/ }));
    const swimlaneNodes = container.querySelectorAll("[data-canvas-swimlane-node]");
    expect(swimlaneNodes.length).toBeGreaterThan(0);
    for (const nodeEl of swimlaneNodes) {
      expect(nodeEl.querySelector(".canvas-node-agent")).not.toBeNull();
      expect(nodeEl.querySelector(".canvas-node-head .canvas-node-agent")).toBeNull();
    }
    const rootLane = container.querySelector(
      '[data-canvas-swimlane-lane="lane:model-root:model-root"]',
    ) as HTMLElement;
    const rootLaneMeta = rootLane.querySelector(
      ".canvas-swimlane-meta",
    ) as HTMLElement;
    expect(rootLaneMeta).toHaveTextContent("agy · gemini-4-neon-high");
    expect(rootLaneMeta).toHaveAttribute("title", "agy · gemini-4-neon-high");
    expect(rootLane.querySelector(".canvas-swimlane-title")).toHaveAttribute(
      "title",
      expect.stringContaining("agy · gemini-4-neon-high"),
    );
    const childLane = container.querySelector(
      '[data-canvas-swimlane-lane="lane:model-root:model-root.b1"]',
    ) as HTMLElement;
    const childLaneMeta = childLane.querySelector(
      ".canvas-swimlane-meta",
    ) as HTMLElement;
    expect(childLaneMeta).toHaveTextContent("claude · claude-opus-5-5");
    expect(childLaneMeta).toHaveAttribute(
      "title",
      "claude · group/claude-opus-5-5",
    );
  });

  it("shows visible lane count and hidden branch count in the swimlane cluster header", () => {
    useDashboardStore.getState().setCanvasVisualMode("swimlane");
    const topics = [
      makeTopic("sw-lane-root", "running", {
        branches: ["sw-lane-root.b1", "sw-lane-root.b2"],
      }),
      makeTopic("sw-lane-root.b1", "running", { parent: "sw-lane-root" }),
      makeTopic("sw-lane-root.b2", "merged", {
        parent: "sw-lane-root",
        merged: "2026-12-24T10:05:00Z",
      }),
    ];
    const { container } = render(
      <CanvasView topics={topics} latestEvents={{}} onSelect={vi.fn()} />,
    );
    expect(
      container.querySelector('[data-canvas-node="sw-lane-root.b2"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-canvas-node="sw-lane-root.b1"]'),
    ).toBeTruthy();
    const meta = container.querySelector(
      '[data-canvas-cluster="sw-lane-root"] .canvas-cluster-meta',
    ) as HTMLElement;
    expect(meta.textContent).toContain("2 路泳道");
    expect(meta.textContent).toContain("已藏 1");
  });
});

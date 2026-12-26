import React from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { makeTopic } from "../test/fixtures";
import type { OrchestrationPayload } from "../types";
import { FlowView } from "./FlowView";

const mockHook = vi.hoisted(() => ({
  data: null as OrchestrationPayload | null,
  loading: false,
  error: null as string | null,
  reload: vi.fn(),
  ensureTopicSummaries: vi.fn().mockResolvedValue({ ok: true, enabled: true, queued: [] }),
}));

vi.mock("../hooks/use-orchestration", () => ({
  useOrchestration: () => mockHook,
}));

vi.mock("../lib/api", () => ({
  ensureTopicSummaries: (...args: unknown[]) => mockHook.ensureTopicSummaries(...args),
}));

const BASE_MS = Date.parse("2026-12-22T14:40:00+08:00");

function makePayload(): OrchestrationPayload {
  return {
    generatedAt: "2026-12-22T14:45:00+08:00",
    requestedTopic: "discuss-root",
    rootTopic: "discuss-root",
    mode: "discuss_async",
    goal: "并发验证调度编排流与黑板收敛",
    summaryText: "2 路异步任务池已收口",
    stages: [
      { key: "dispatch", label: "派发", status: "done", detail: "2 分支" },
      { key: "execute", label: "执行", status: "done", detail: "峰值 2×" },
      { key: "board", label: "黑板", status: "done", detail: "2/2 tasks" },
      { key: "converge", label: "收口", status: "done", detail: "已收敛" },
    ],
    metrics: {
      nodeCount: 3,
      branchCount: 2,
      runningCount: 0,
      failedCount: 0,
      mergedCount: 2,
      peakConcurrency: 2,
      wallDurationMs: 120_000,
      medianBranchDurationMs: 30_000,
      postsCount: 2,
      tasksTotal: 2,
      tasksDone: 2,
      converged: true,
      usage: {
        turns: 3,
        inputTokens: 80_000,
        outputTokens: 20_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 100_000,
        costUsd: 1.25,
        durationMs: 110_000,
      },
    },
    timeWindow: {
      startMs: BASE_MS,
      endMs: BASE_MS + 120_000,
      durationMs: 120_000,
    },
    nodes: [
      {
        name: "discuss-root",
        label: "discuss-root",
        parent: null,
        role: "root",
        agent: "claude",
        model: "group/deepseek1214[1m]",
        status: "idle",
        peerState: "verified",
        goal: "并发验证调度编排流与黑板收敛",
        task: null,
        summary: "2 路异步任务池已收口",
        turns: 1,
        durationMs: 5_000,
        startAt: new Date(BASE_MS).toISOString(),
        endAt: new Date(BASE_MS + 5_000).toISOString(),
        updatedAt: new Date(BASE_MS + 120_000).toISOString(),
        worktreeBranch: null,
        mergedAt: null,
        closedAt: null,
        quotaFallbackCount: 0,
        isRunning: false,
        runningElapsedSec: null,
        usage: null,
        taskIds: [],
        postCount: 0,
        hasError: false,
      },
      {
        name: "discuss-root.b1-fast",
        label: "b1-fast",
        parent: "discuss-root",
        role: "branch",
        agent: "claude",
        model: "group/deepseek1214[1m]",
        status: "merged",
        peerState: "merged",
        goal: "快速分支",
        task: "完成后端接口",
        summary: null,
        turns: 1,
        durationMs: 20_000,
        startAt: new Date(BASE_MS + 5_000).toISOString(),
        endAt: new Date(BASE_MS + 25_000).toISOString(),
        updatedAt: new Date(BASE_MS + 25_000).toISOString(),
        worktreeBranch: "peer/discuss-root.b1-fast",
        mergedAt: "2026-12-22T14:43:00+08:00",
        closedAt: null,
        quotaFallbackCount: 0,
        isRunning: false,
        runningElapsedSec: null,
        usage: {
          turns: 1,
          inputTokens: 30_000,
          outputTokens: 10_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 40_000,
          costUsd: 0.45,
          durationMs: 20_000,
        },
        taskIds: [1],
        postCount: 1,
        hasError: false,
      },
      {
        name: "discuss-root.b2-slow",
        label: "b2-slow",
        parent: "discuss-root",
        role: "branch",
        agent: "claude",
        model: "group/deepseek1214[1m]",
        status: "merged",
        peerState: "merged",
        goal: "慢节点分支",
        task: "完成前端渲染",
        summary: null,
        turns: 2,
        durationMs: 90_000,
        startAt: new Date(BASE_MS + 5_000).toISOString(),
        endAt: new Date(BASE_MS + 95_000).toISOString(),
        updatedAt: new Date(BASE_MS + 95_000).toISOString(),
        worktreeBranch: "peer/discuss-root.b2-slow",
        mergedAt: "2026-12-22T14:44:00+08:00",
        closedAt: null,
        quotaFallbackCount: 0,
        isRunning: false,
        runningElapsedSec: null,
        usage: {
          turns: 2,
          inputTokens: 50_000,
          outputTokens: 10_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 60_000,
          costUsd: 0.8,
          durationMs: 90_000,
        },
        taskIds: [2],
        postCount: 1,
        hasError: false,
      },
    ],
    edges: [
      {
        id: "e1",
        from: "discuss-root",
        to: "discuss-root.b1-fast",
        kind: "dispatch",
      },
      {
        id: "e2",
        from: "discuss-root",
        to: "discuss-root.b2-slow",
        kind: "dispatch",
      },
    ],
    timeline: [
      {
        id: "sp-1",
        topic: "discuss-root.b1-fast",
        label: "b1-fast",
        round: 1,
        agent: "claude",
        model: "group/deepseek1214[1m]",
        startMs: BASE_MS + 5_000,
        endMs: BASE_MS + 25_000,
        durationMs: 20_000,
        status: "done",
        tokens: 40_000,
        costUsd: 0.45,
        logFile: "001-claude.log",
        estimated: false,
      },
      {
        id: "sp-2",
        topic: "discuss-root.b2-slow",
        label: "b2-slow",
        round: 1,
        agent: "claude",
        model: "group/deepseek1214[1m]",
        startMs: BASE_MS + 5_000,
        endMs: BASE_MS + 95_000,
        durationMs: 90_000,
        status: "done",
        tokens: 60_000,
        costUsd: 0.8,
        logFile: "001-claude.log",
        estimated: false,
      },
    ],
    boardTicks: [
      {
        seq: 1,
        timeMs: BASE_MS + 20_000,
        time: "2026-12-22T14:40:20+08:00",
        topic: "discuss-root.b1-fast",
        author: "b1-fast",
        kind: "finding",
        taskId: 1,
        replyTo: null,
        preview: "后端 SQLite 读取验证通过",
      },
      {
        seq: 2,
        timeMs: BASE_MS + 90_000,
        time: "2026-12-22T14:41:30+08:00",
        topic: "discuss-root.b2-slow",
        author: "b2-slow",
        kind: "converge",
        taskId: 2,
        replyTo: 1,
        preview: "前后端契约一致，可以收口",
      },
    ],
    board: {
      source: "sqlite",
      head: 2,
      counts: { finding: 1, converge: 1 },
      posts: [
        {
          seq: 1,
          time: "2026-12-22T14:40:20+08:00",
          from: "b1-fast",
          topic: "discuss-root.b1-fast",
          kind: "finding",
          taskId: 1,
          replyTo: null,
          text: "后端 SQLite 读取验证通过",
        },
        {
          seq: 2,
          time: "2026-12-22T14:41:30+08:00",
          from: "b2-slow",
          topic: "discuss-root.b2-slow",
          kind: "converge",
          taskId: 2,
          replyTo: 1,
          text: "前后端契约一致，可以收口",
        },
      ],
      tasks: [
        {
          id: 1,
          parentId: null,
          title: "实现 SQLite 黑板读取",
          body: "",
          status: "proved",
          owner: "b1-fast",
          result: "63/63 Node tests passed",
          verifyCmd: "npm run test:node",
        },
        {
          id: 2,
          parentId: 1,
          title: "实现前端编排流组件",
          body: "",
          status: "done",
          owner: "b2-slow",
          result: "Web tests passed",
        },
      ],
    },
    plan: null,
    artifacts: [
      { name: "discuss-20261222-144459.md", bytes: 2048, mtime: null },
    ],
  };
}

describe("FlowView", () => {
  beforeEach(() => {
    mockHook.data = makePayload();
    mockHook.loading = false;
    mockHook.error = null;
    mockHook.reload.mockClear();
    mockHook.ensureTopicSummaries.mockClear();
  });

  it("renders topology, swimlanes with straggler badge, blackboard task tree and reply threads", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const topics = [
      makeTopic("discuss-root", "idle", {
        branches: ["discuss-root.b1-fast", "discuss-root.b2-slow"],
        hasBoard: true,
        boardSummary: { posts: 2, tasksTotal: 2, tasksDone: 2, converged: true },
        displayTitle: "并发编排与黑板收口验证",
        displaySummary: "2 路异步分支均已合并并通过门禁。",
      }),
      makeTopic("discuss-root.b1-fast", "merged", {
        parent: "discuss-root",
        displayTitle: "后端 SQLite 黑板读取实现",
      }),
      makeTopic("discuss-root.b2-slow", "merged", {
        parent: "discuss-root",
        displayTitle: "前端编排拓扑与泳道视图",
      }),
      makeTopic("solo-topic", "idle"),
    ];

    const { container } = render(
      <FlowView
        topics={topics}
        selectedTopic="discuss-root"
        overviewGeneratedAt="2026-12-22T14:45:00+08:00"
        onSelect={onSelect}
      />,
    );

    expect(container.querySelector("[data-flow-view]")).toBeTruthy();
    expect(container.querySelector(".flow-sidebar")).toBeNull();
    expect(container.querySelector("[data-flow-board]")).toBeTruthy();
    expect(screen.getAllByText("并发编排与黑板收口验证").length).toBeGreaterThan(0);
    expect(screen.getByText("2 路异步分支均已合并并通过门禁。")).toBeVisible();
    expect(screen.getAllByText("后端 SQLite 黑板读取实现").length).toBeGreaterThan(0);
    expect(screen.getAllByText("前端编排拓扑与泳道视图").length).toBeGreaterThan(0);
    expect(screen.getByText("实现 SQLite 黑板读取")).toBeVisible();
    expect(screen.getByText("实现前端编排流组件")).toBeVisible();
    expect(screen.getByText("后端 SQLite 读取验证通过")).toBeVisible();
    expect(screen.getAllByText("慢节点").length).toBeGreaterThan(0);

    // Click a timeline span to select that branch topic
    const spanBtn = container.querySelector(
      '[data-flow-span="sp-1"]',
    ) as HTMLButtonElement;
    expect(spanBtn).toBeTruthy();
    await user.click(spanBtn);
    expect(onSelect).toHaveBeenCalledWith("discuss-root.b1-fast");
  });

  it("shows 已归档 for a static family with no tasks instead of hardcoding 进行中", () => {
    const payload = makePayload();
    payload.metrics.converged = false;
    payload.metrics.convergeState = "none";
    payload.convergeState = "none";
    payload.metrics.runningCount = 0;
    payload.metrics.postsCount = 2;
    payload.metrics.tasksTotal = 0;
    payload.metrics.tasksDone = 0;
    payload.board.tasks = [];
    payload.nodes = payload.nodes.map((node) => ({
      ...node,
      status: "idle",
      effectiveStatus: "idle",
      isRunning: false,
      mergedAt: null,
      peerState: null,
    }));
    mockHook.data = payload;

    const { container } = render(
      <FlowView
        topics={[makeTopic("discuss-root", "idle")]}
        selectedTopic="discuss-root"
        onSelect={vi.fn()}
      />,
    );

    const boardCard = container.querySelector(
      '[data-flow-special="board"]',
    ) as HTMLElement;
    expect(boardCard).toBeTruthy();
    expect(boardCard.textContent).toContain("已归档");
    expect(boardCard.textContent).not.toContain("进行中");
    expect(boardCard.textContent).not.toContain("已收敛");
    const convergeCard = container.querySelector(
      '[data-flow-special="converge"]',
    ) as HTMLElement;
    expect(convergeCard.textContent).toContain("已归档");
  });

  it("promotes an anchor root to 运行中 from backend effectiveStatus or a running child", () => {
    const topics = [
      makeTopic("discuss-root", "idle", {
        branches: ["discuss-root.b1-fast", "discuss-root.b2-slow"],
      }),
      makeTopic("discuss-root.b1-fast", "running", { parent: "discuss-root" }),
      makeTopic("discuss-root.b2-slow", "idle", { parent: "discuss-root" }),
    ];

    const backendPayload = makePayload();
    backendPayload.nodes = backendPayload.nodes.map((node) =>
      node.role === "root"
        ? { ...node, status: "idle", effectiveStatus: "running", isRunning: false }
        : {
            ...node,
            status: "idle",
            effectiveStatus: "idle",
            isRunning: false,
            mergedAt: null,
            peerState: null,
          },
    );
    mockHook.data = backendPayload;
    const first = render(
      <FlowView
        topics={topics}
        selectedTopic="discuss-root"
        onSelect={vi.fn()}
      />,
    );
    const firstRootCard = first.container.querySelector(
      '[data-flow-node="discuss-root"]',
    ) as HTMLElement;
    expect(firstRootCard.textContent).toContain("运行中");
    expect(firstRootCard.textContent).not.toContain("已完成");
    first.unmount();

    const fallbackPayload = makePayload();
    fallbackPayload.metrics.converged = false;
    fallbackPayload.metrics.convergeState = "pending";
    fallbackPayload.metrics.runningCount = 1;
    fallbackPayload.nodes = fallbackPayload.nodes.map((node) => {
      const next = { ...node };
      delete next.effectiveStatus;
      if (node.role === "root") {
        return { ...next, status: "idle", isRunning: false };
      }
      if (node.name === "discuss-root.b1-fast") {
        return {
          ...next,
          status: "running",
          isRunning: true,
          mergedAt: null,
          peerState: null,
        };
      }
      return { ...next, status: "idle", mergedAt: null, peerState: null };
    });
    mockHook.data = fallbackPayload;
    const second = render(
      <FlowView
        topics={topics}
        selectedTopic="discuss-root"
        onSelect={vi.fn()}
      />,
    );
    const secondRootCard = second.container.querySelector(
      '[data-flow-node="discuss-root"]',
    ) as HTMLElement;
    expect(secondRootCard.textContent).toContain("运行中");
    expect(secondRootCard.textContent).not.toContain("已完成");
  });

  it("resets board kind filter and expanded posts when switching topics", async () => {
    const user = userEvent.setup();
    mockHook.data = makePayload();
    const topics = [
      makeTopic("discuss-root", "idle", {
        branches: ["discuss-root.b1-fast", "discuss-root.b2-slow"],
      }),
      makeTopic("other-root", "idle"),
    ];
    const { container, rerender } = render(
      <FlowView
        topics={topics}
        selectedTopic="discuss-root"
        overviewGeneratedAt="sig-a"
        onSelect={vi.fn()}
      />,
    );
    const findingFilter = container.querySelector(
      '[data-flow-kind-filter="finding"]',
    ) as HTMLButtonElement;
    await user.click(findingFilter);
    expect(findingFilter.getAttribute("aria-pressed")).toBe("true");
    const postToggle = container.querySelector(
      '[data-flow-post-toggle="1"]',
    ) as HTMLButtonElement;
    await user.click(postToggle);
    expect(postToggle.getAttribute("aria-expanded")).toBe("true");

    mockHook.data = {
      ...makePayload(),
      requestedTopic: "other-root",
      rootTopic: "other-root",
    };
    rerender(
      <FlowView
        topics={topics}
        selectedTopic="other-root"
        overviewGeneratedAt="sig-b"
        onSelect={vi.fn()}
      />,
    );
    const allFilter = container.querySelector(
      '[data-flow-kind-filter="all"]',
    ) as HTMLButtonElement;
    const findingAfter = container.querySelector(
      '[data-flow-kind-filter="finding"]',
    ) as HTMLButtonElement;
    expect(allFilter.getAttribute("aria-pressed")).toBe("true");
    expect(findingAfter.getAttribute("aria-pressed")).toBe("false");
    const postToggleAfter = container.querySelector(
      '[data-flow-post-toggle="1"]',
    ) as HTMLButtonElement;
    expect(postToggleAfter.getAttribute("aria-expanded")).toBe("false");
  });
});

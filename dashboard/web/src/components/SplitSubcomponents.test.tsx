import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { buildCanvasGraph } from "../lib/canvas-layout";
import { EMPTY_FILTERS } from "../lib/filters";
import { buildReplyThreads, buildTaskTree } from "../lib/orchestration";
import { makeTurn, makeTopic } from "../test/fixtures";
import type { OrchestrationPayload } from "../types";
import { CanvasChrome, CanvasWorld } from "./CanvasWorld";
import { StageStepper } from "./FlowSubcomponents";
import { FlowTimelineBoard } from "./FlowTimelineBoard";
import { BoardSection, PlanTab, TranscriptTab } from "./InspectorTabs";

describe("split view subcomponents", () => {
  it("renders CanvasWorld nodes (host/board/worker) and dispatches CanvasChrome HUD controls", () => {
    const root = makeTopic("root-main", "running", {
      branches: ["root-main.b1"],
      hasBoard: true,
      boardSummary: {
        posts: 3,
        tasksTotal: 2,
        tasksDone: 1,
        converged: false,
      },
    });
    const child = makeTopic("root-main.b1", "running", { parent: "root-main" });
    const graph = buildCanvasGraph([root, child], EMPTY_FILTERS, {
      mode: "active",
      boardScope: "orchestrated",
    });
    const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));

    const onNodeClick = vi.fn();
    const zoomBy = vi.fn();
    const resetScale = vi.fn();
    const fitView = vi.fn();
    const toggleMinimap = vi.fn();
    const resetLayout = vi.fn();

    render(
      <div>
        <CanvasWorld
          viewport={{ x: 0, y: 0, scale: 1 }}
          visibleClusters={graph.clusters}
          visibleEdges={graph.edges}
          visibleNodes={graph.nodes}
          nodeMap={nodeMap}
          selectedTopic="root-main"
          latestEvents={{}}
          startClusterDrag={vi.fn()}
          startNodeDrag={vi.fn()}
          handleNodeClick={onNodeClick}
        />
        <CanvasChrome
          graph={graph}
          showMinimap
          minimap={{
            minX: 0,
            minY: 0,
            ratio: 0.1,
            offsetX: 0,
            offsetY: 0,
            toMiniX: (v) => v * 0.1,
            toMiniY: (v) => v * 0.1,
            viewRect: { x: 0, y: 0, w: 40, h: 30 },
          }}
          zoomPercent={100}
          hasManualOffsets
          handleMinimapClick={vi.fn()}
          zoomBy={zoomBy}
          resetScale={resetScale}
          fitView={fitView}
          toggleMinimap={toggleMinimap}
          resetLayout={resetLayout}
        />
      </div>,
    );

    expect(screen.getByText("SHARED BOARD")).toBeInTheDocument();
    fireEvent.click(screen.getByText("SHARED BOARD"));
    expect(onNodeClick).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByLabelText("放大画布"));
    expect(zoomBy).toHaveBeenCalledWith(1.18);
    fireEvent.click(screen.getByLabelText("重置缩放为 100%"));
    expect(resetScale).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("Fit"));
    expect(fitView).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("Map"));
    expect(toggleMinimap).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("Auto"));
    expect(resetLayout).toHaveBeenCalledTimes(1);
  });

  it("renders StageStepper & FlowTimelineBoard with DAG task tree and post filter controls", () => {
    const payload: OrchestrationPayload = {
      generatedAt: "2026-12-24T10:02:00.000Z",
      requestedTopic: "root",
      rootTopic: "root",
      mode: "discuss",
      goal: "验证锁超时逻辑",
      summaryText: null,
      stages: [
        { key: "dispatch", label: "派发", status: "done", detail: "2 branches" },
        { key: "execute", label: "执行", status: "active", detail: "1 running" },
        { key: "board", label: "黑板", status: "idle", detail: "waiting" },
        { key: "converge", label: "收口", status: "idle", detail: "waiting" },
      ],
      metrics: {
        nodeCount: 1,
        branchCount: 0,
        runningCount: 1,
        failedCount: 0,
        mergedCount: 0,
        peakConcurrency: 1,
        wallDurationMs: 10_000,
        medianBranchDurationMs: 10_000,
        postsCount: 1,
        tasksTotal: 1,
        tasksDone: 0,
        converged: false,
        usage: null,
      },
      timeWindow: { startMs: 1000, endMs: 11_000, durationMs: 10_000 },
      nodes: [],
      edges: [],
      timeline: [],
      boardTicks: [
        {
          seq: 1,
          timeMs: 5000,
          time: "2026-12-24T10:00:05.000Z",
          author: "claude",
          topic: "root",
          kind: "finding",
          taskId: 1,
          replyTo: null,
          preview: "定位锁热点",
        },
      ],
      board: {
        source: "sqlite",
        head: 1,
        counts: { open: 1, claimed: 0, proved: 0, refuted: 0, split: 0, done: 0 },
        posts: [
          {
            seq: 1,
            time: "2026-12-24T10:00:05.000Z",
            from: "claude",
            topic: "root",
            kind: "finding",
            replyTo: null,
            taskId: 1,
            text: "定位锁热点详情",
          },
        ],
        tasks: [
          {
            id: 1,
            parentId: null,
            dependsOn: [],
            title: "验证锁超时逻辑",
            body: "补充并发单测",
            status: "open",
            owner: "claude",
            result: "",
          },
        ],
      },
      plan: null,
      artifacts: [],
    };

    const setFilter = vi.fn();
    render(
      <div>
        <StageStepper stages={payload.stages} />
        <FlowTimelineBoard
          displayData={payload}
          topicByName={new Map([["root", makeTopic("root", "running")]])}
          windowInfo={{ startMs: 1000, durationMs: 10_000 }}
          lanes={[]}
          focusedTopic="root"
          hoveredTopic={null}
          highlightTopic="root"
          boardHasContent
          boardKindFilter="all"
          taskTree={buildTaskTree(payload.board.tasks)}
          threads={buildReplyThreads(payload.board.posts)}
          expandedTasks={new Set()}
          expandedPosts={new Set()}
          setHoveredTopic={vi.fn()}
          setBoardKindFilter={setFilter}
          onSelect={vi.fn()}
          handleSpanSelect={vi.fn()}
          toggleTask={vi.fn()}
          togglePost={vi.fn()}
          resolveAuthor={() => "root"}
        />
      </div>,
    );

    expect(screen.getByText("验证锁超时逻辑")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "finding" }));
    expect(setFilter).toHaveBeenCalledWith("finding");
  });

  it("renders InspectorTabs (TranscriptTab fold/expand, PlanTab raw toggle, BoardSection)", () => {
    const turns = [
      makeTurn(1, "第一轮历史对话"),
      makeTurn(2, "第二轮历史对话"),
      makeTurn(3, "第三轮最新提问"),
      makeTurn(4, "第四轮最新回答"),
    ];

    render(
      <div>
        <TranscriptTab turns={turns} />
        <PlanTab
          plan={{
            raw: "| Node | Task |\n| --- | --- |\n| N1 | 重构存储层 |",
            nodes: [
              {
                node: "N1",
                task: "重构存储层",
                agent: "claude",
                deps: "-",
                rw: "rw",
                status: "done",
              },
            ],
            decisions: ["采用单向无环依赖"],
          }}
        />
        <BoardSection
          entries={[
            {
              seq: 1,
              time: "2026-12-24T10:00:00.000Z",
              from: "claude",
              topic: "root",
              kind: "decision",
              replyTo: null,
              taskId: null,
              text: "达成架构共识",
            },
          ]}
          tasks={[]}
        />
      </div>,
    );

    // Latest 2 turns expanded by default; older turns collapsed until "展开全部"
    expect(screen.getByText("第四轮最新回答")).toBeInTheDocument();
    fireEvent.click(screen.getByText("全部展开"));
    expect(screen.getByText("第一轮历史对话")).toBeInTheDocument();

    // PlanTab hides raw markdown when structured table exists until toggle clicked
    expect(screen.getByText("重构存储层")).toBeInTheDocument();
    expect(screen.queryByText(/\| Node \| Task \|/)).toBeNull();
    fireEvent.click(screen.getByText("原始 plan.md"));
    expect(screen.getByText(/\| Node \| Task \|/)).toBeInTheDocument();

    expect(screen.getByText("达成架构共识")).toBeInTheDocument();
  });
});

// [INPUT]: 依赖 ../hooks/use-orchestration、../lib/flow-topology、./FlowSubcomponents 与 ./FlowTimelineBoard
// [OUTPUT]: 导出 FlowView 编排全链路主视图（汇总指标头、四阶段步进条、SVG 拓扑图、并发泳道与黑板面板，消费 convergeState 三态与根节点家族聚合状态）
// [POS]: dashboard/web/src/components 的编排可视化核心面板，按需懒加载嵌入 Inspector 的「编排」标签页
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Clock3,
  Coins,
  GitBranch,
  GitMerge,
  LoaderCircle,
  MessageSquare,
  Play,
  RefreshCw,
  TriangleAlert,
} from "lucide-react";

import { useOrchestration } from "../hooks/use-orchestration";
import { ensureTopicSummaries } from "../lib/api";
import {
  BOARD_W,
  BOARD_X,
  BRANCH_W,
  BRANCH_X,
  buildTopology,
  modeTone,
  resolveAuthorNode,
  timelineWindow,
  type BoardKindFilter,
} from "../lib/flow-topology";
import {
  formatDuration,
  statusLabel,
  statusTone,
} from "../lib/format";
import {
  buildReplyThreads,
  buildTaskTree,
  formatCostUsd,
  formatTokens,
  isStragglerNode,
  orchestrationModeLabel,
  resolveRootTopic,
} from "../lib/orchestration";
import { cn } from "../lib/utils";
import type {
  OrchestrationNode,
  TimelineSpan,
  TopicStatus,
  TopicSummary,
} from "../types";
import { FlowNodeCard, StageStepper } from "./FlowSubcomponents";
import { FlowTimelineBoard } from "./FlowTimelineBoard";
import { Badge, EmptyState, IconButton } from "./ui/primitives";

const FAMILY_STATUS_PRIORITY: Record<TopicStatus, number> = {
  deadlock: 0,
  stalled: 1,
  running: 2,
  unmerged: 3,
  failed: 4,
  merged: 5,
  idle: 6,
};

function aggregateFamilyStatus(nodes: OrchestrationNode[]): TopicStatus | null {
  let best: TopicStatus | null = null;
  let bestPriority = Number.POSITIVE_INFINITY;
  for (const node of nodes) {
    const status = node.effectiveStatus ?? node.status;
    const priority = FAMILY_STATUS_PRIORITY[status] ?? 6;
    if (priority < bestPriority) {
      best = status;
      bestPriority = priority;
    }
  }
  return best;
}

export interface FlowViewProps {
  topics: TopicSummary[];
  selectedTopic: string | null;
  highlightedTopic?: string | null;
  overviewGeneratedAt?: string | null;
  onSelect: (name: string) => void;
}

export function FlowView({
  topics,
  selectedTopic,
  highlightedTopic,
  overviewGeneratedAt,
  onSelect,
}: FlowViewProps) {
  const [hoveredTopic, setHoveredTopic] = useState<string | null>(null);
  const [boardKindFilter, setBoardKindFilter] =
    useState<BoardKindFilter>("all");
  const [expandedPosts, setExpandedPosts] = useState<Set<number>>(
    () => new Set(),
  );
  const [expandedTasks, setExpandedTasks] = useState<Set<number>>(
    () => new Set(),
  );
  const prefetchedFamilyRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    setBoardKindFilter("all");
    setExpandedPosts(new Set());
    setExpandedTasks(new Set());
    setHoveredTopic(null);
  }, [selectedTopic]);

  const topicByName = useMemo(
    () => new Map(topics.map((topic) => [topic.name, topic])),
    [topics],
  );

  const activeRoot = useMemo(
    () => resolveRootTopic(topics, selectedTopic) || selectedTopic || null,
    [topics, selectedTopic],
  );

  const { data, loading, error, reload } = useOrchestration(
    activeRoot,
    overviewGeneratedAt,
  );
  const displayData = useMemo(() => {
    if (!data || !activeRoot) return null;
    if (
      data.rootTopic !== activeRoot &&
      data.requestedTopic !== activeRoot
    ) {
      return null;
    }
    return data;
  }, [activeRoot, data]);

  // Ensure any stale nodes in the viewed orchestration family get AI summaries
  useEffect(() => {
    if (!displayData?.nodes?.length) return;
    const stale: Array<{ name: string; reqKey: string }> = [];
    for (const node of displayData.nodes) {
      const summary = topicByName.get(node.name);
      if (!summary?.summaryStale) continue;
      const reqKey = `${node.name}:${summary.summaryFingerprint || summary.updatedAt || ""}`;
      if (prefetchedFamilyRef.current.has(reqKey)) continue;
      stale.push({ name: node.name, reqKey });
    }
    if (stale.length === 0) return;
    const timer = window.setTimeout(() => {
      const names: string[] = [];
      for (const entry of stale) {
        if (prefetchedFamilyRef.current.has(entry.reqKey)) continue;
        prefetchedFamilyRef.current.add(entry.reqKey);
        names.push(entry.name);
      }
      if (names.length > 0) {
        void ensureTopicSummaries(names).catch(() => {});
      }
    }, 150);
    return () => window.clearTimeout(timer);
  }, [displayData?.nodes, topicByName]);

  const topology = useMemo(
    () => (displayData ? buildTopology(displayData) : null),
    [displayData],
  );
  const taskTree = useMemo(
    () => buildTaskTree(displayData?.board?.tasks || []),
    [displayData],
  );
  const filteredPosts = useMemo(() => {
    const posts = displayData?.board?.posts || [];
    if (boardKindFilter === "all") return posts;
    return posts.filter(
      (post) =>
        String(post.kind || "").toLowerCase() === boardKindFilter,
    );
  }, [boardKindFilter, displayData]);
  const threads = useMemo(
    () => buildReplyThreads(filteredPosts),
    [filteredPosts],
  );

  const focusedTopic = highlightedTopic || selectedTopic;
  const highlightTopic = hoveredTopic || focusedTopic;
  const windowInfo = useMemo(
    () => (displayData ? timelineWindow(displayData) : null),
    [displayData],
  );

  const boardHasContent = Boolean(
    displayData &&
      ((displayData.board?.posts?.length || 0) > 0 ||
        (displayData.board?.tasks?.length || 0) > 0),
  );
  const rootNode =
    displayData?.nodes?.find((node) => node.role === "root") ||
    displayData?.nodes?.find(
      (node) => node.name === displayData.rootTopic,
    ) ||
    displayData?.nodes?.[0] ||
    null;
  const convergeState: "converged" | "pending" | "none" = useMemo(() => {
    if (!displayData) return "none";
    return (
      displayData.metrics.convergeState ??
      displayData.convergeState ??
      (displayData.metrics.converged ? "converged" : "pending")
    );
  }, [displayData]);
  const rootStatus: TopicStatus | null = useMemo(() => {
    if (!rootNode) return null;
    return (
      rootNode.effectiveStatus ??
      aggregateFamilyStatus(displayData?.nodes || []) ??
      rootNode.status
    );
  }, [displayData?.nodes, rootNode]);

  function togglePost(seq: number) {
    setExpandedPosts((current) => {
      const next = new Set(current);
      if (next.has(seq)) next.delete(seq);
      else next.add(seq);
      return next;
    });
  }

  function toggleTask(id: number) {
    setExpandedTasks((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function handleSpanSelect(span: TimelineSpan) {
    if (displayData?.nodes.some((node) => node.name === span.topic)) {
      onSelect(span.topic);
      return;
    }
    if (topics.some((topic) => topic.name === span.topic)) {
      onSelect(span.topic);
    }
  }

  const lanes = useMemo(() => {
    if (!displayData) return [];
    const nodes = displayData.nodes || [];
    const spans = displayData.timeline || [];
    const nodeNames = new Set(nodes.map((node) => node.name));
    const laneList: Array<{
      name: string;
      node: OrchestrationNode | null;
      spans: TimelineSpan[];
    }> = nodes.map((node) => ({
      name: node.name,
      node,
      spans: spans.filter((span) => span.topic === node.name),
    }));
    const extraNames = [
      ...new Set(
        spans
          .map((span) => span.topic)
          .filter((topic) => topic && !nodeNames.has(topic)),
      ),
    ];
    for (const name of extraNames) {
      laneList.push({
        name,
        node: null,
        spans: spans.filter((span) => span.topic === name),
      });
    }
    return laneList;
  }, [displayData]);

  const resolveAuthor = (author: string | null | undefined, preferredTopic?: string | null) =>
    resolveAuthorNode(author, displayData?.nodes || [], preferredTopic);

  return (
    <div className="flow-view is-embedded" data-flow-view>
      <div className="flow-main" data-flow-main>
        {!activeRoot ? (
          <div className="flow-empty-wrap">
            <EmptyState
              title="暂无编排 Run"
              description="选择话题或在看板中打开带分支 / 黑板的话题。"
            />
          </div>
        ) : !displayData ? (
          error ? (
            <div className="flow-error-panel" role="alert">
              <TriangleAlert className="h-4 w-4" />
              <span>{error}</span>
              <button
                type="button"
                className="flow-retry-button"
                data-flow-action="retry"
                onClick={reload}
              >
                重试
              </button>
            </div>
          ) : (
            <div className="flow-loading-panel" data-flow-loading>
              <LoaderCircle className="h-4 w-4 animate-spin" />
              正在加载编排拓扑…
            </div>
          )
        ) : (
          <>
            {error ? (
              <div className="flow-inline-error" role="alert">
                <TriangleAlert className="h-3.5 w-3.5" />
                <span>刷新失败：{error}</span>
                <button
                  type="button"
                  className="flow-retry-button"
                  onClick={reload}
                >
                  重试
                </button>
              </div>
            ) : null}

            <section
              className="flow-summary"
              aria-label="编排摘要"
              data-flow-summary
            >
              <div className="flow-summary-head">
                <div className="flow-summary-title-group">
                  <Badge
                    tone={modeTone(displayData.mode)}
                    mono
                    title={`mode: ${displayData.mode}`}
                  >
                    {orchestrationModeLabel(displayData.mode)}
                  </Badge>
                  <h2
                    className={cn(
                      "flow-summary-title",
                      !topicByName.get(displayData.rootTopic)?.displayTitle &&
                        "font-mono",
                    )}
                    title={
                      topicByName.get(displayData.rootTopic)?.displayTitle
                        ? `${topicByName.get(displayData.rootTopic)?.displayTitle}\n${displayData.rootTopic}`
                        : displayData.rootTopic
                    }
                  >
                    {topicByName.get(displayData.rootTopic)?.displayTitle ||
                      displayData.rootTopic}
                  </h2>
                  {topicByName.get(displayData.rootTopic)?.displayTitle ? (
                    <span className="flow-summary-id font-mono">
                      {displayData.rootTopic}
                    </span>
                  ) : null}
                  {rootNode && rootStatus ? (
                    <Badge tone={statusTone(rootStatus)} mono>
                      {statusLabel(rootStatus)}
                    </Badge>
                  ) : null}
                  {convergeState === "converged" ? (
                    <Badge tone="green" mono>
                      已收敛
                    </Badge>
                  ) : null}
                </div>
                <div className="flow-summary-actions">
                  {loading ? (
                    <span className="flow-refreshing font-mono">
                      刷新中…
                    </span>
                  ) : null}
                  <IconButton
                    label="刷新编排"
                    size="xs"
                    variant="ghost"
                    data-flow-action="refresh"
                    onClick={reload}
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                  </IconButton>
                </div>
              </div>

              {topicByName.get(displayData.rootTopic)?.displaySummary ||
              displayData.goal ||
              displayData.summaryText ? (
                <p
                  className="flow-summary-goal"
                  title={
                    topicByName.get(displayData.rootTopic)?.displaySummary ||
                    displayData.goal ||
                    displayData.summaryText ||
                    ""
                  }
                >
                  {topicByName.get(displayData.rootTopic)?.displaySummary ||
                    displayData.goal ||
                    displayData.summaryText}
                </p>
              ) : null}

              <div className="flow-metrics" data-flow-metrics>
                <span className="flow-metric" data-flow-metric="nodes">
                  <GitBranch className="h-3 w-3" />
                  <strong className="font-mono tabular">
                    {displayData.metrics.nodeCount}
                  </strong>
                  节点 ·{" "}
                  <span className="font-mono tabular">
                    {displayData.metrics.branchCount}
                  </span>{" "}
                  分支
                </span>
                <span className="flow-metric" data-flow-metric="concurrency">
                  <Activity className="h-3 w-3" />
                  峰值并发{" "}
                  <strong className="font-mono tabular">
                    {displayData.metrics.peakConcurrency}
                  </strong>
                </span>
                <span className="flow-metric" data-flow-metric="duration">
                  <Clock3 className="h-3 w-3" />
                  总耗时{" "}
                  <strong className="font-mono tabular">
                    {formatDuration(
                      (displayData.metrics.wallDurationMs ||
                        displayData.timeWindow?.durationMs ||
                        0) / 1000,
                    )}
                  </strong>
                </span>
                <span className="flow-metric" data-flow-metric="merged">
                  <GitMerge className="h-3 w-3" />
                  合入{" "}
                  <strong className="font-mono tabular">
                    {displayData.metrics.mergedCount}
                  </strong>
                </span>
                <span className="flow-metric" data-flow-metric="board">
                  <MessageSquare className="h-3 w-3" />
                  黑板{" "}
                  <span className="font-mono tabular">
                    {displayData.metrics.postsCount}
                  </span>{" "}
                  贴 · 任务{" "}
                  <span className="font-mono tabular">
                    {displayData.metrics.tasksDone}/
                    {displayData.metrics.tasksTotal}
                  </span>
                </span>
                {displayData.metrics.usage ? (
                  <span className="flow-metric" data-flow-metric="usage">
                    <Coins className="h-3 w-3" />
                    <strong className="font-mono tabular">
                      {formatTokens(displayData.metrics.usage.totalTokens)}
                    </strong>{" "}
                    ·{" "}
                    <span className="font-mono tabular">
                      {formatCostUsd(displayData.metrics.usage.costUsd)}
                    </span>
                  </span>
                ) : null}
                {displayData.metrics.runningCount > 0 ? (
                  <span
                    className="flow-metric is-running"
                    data-flow-metric="running"
                  >
                    <Play className="h-3 w-3" />
                    运行中{" "}
                    <span className="font-mono tabular">
                      {displayData.metrics.runningCount}
                    </span>
                  </span>
                ) : null}
                {displayData.metrics.failedCount > 0 ? (
                  <span
                    className="flow-metric is-danger"
                    data-flow-metric="failed"
                  >
                    <TriangleAlert className="h-3 w-3" />
                    失败{" "}
                    <span className="font-mono tabular">
                      {displayData.metrics.failedCount}
                    </span>
                  </span>
                ) : null}
              </div>

              <StageStepper stages={displayData.stages || []} />
            </section>

            {topology ? (
              <section
                className="flow-section flow-topology-section"
                aria-label="编排拓扑"
                data-flow-topology
              >
                <header className="flow-section-head">
                  <div>
                    <h3>编排拓扑</h3>
                    <span>
                      Root → Dispatch → Board → Converge
                    </span>
                  </div>
                  <span className="flow-section-meta font-mono tabular">
                    {displayData.nodes.length} nodes ·{" "}
                    {topology.edges.length} edges
                  </span>
                </header>
                {displayData.nodes.length === 0 ? (
                  <EmptyState
                    title="暂无节点"
                    description="编排接口未返回节点信息。"
                  />
                ) : (
                  <div className="flow-graph-scroll scroll-stable">
                    <div
                      className="flow-graph-canvas"
                      style={{
                        height: `${topology.canvasHeight}px`,
                      }}
                      data-flow-graph
                      data-graph-compact={topology.compact ? "true" : "false"}
                    >
                      <div
                        className="flow-graph-band is-root"
                        style={{
                          left: `${topology.rootBox.x / 10}%`,
                          width: `${topology.rootBox.w / 10}%`,
                        }}
                      />
                      <div
                        className="flow-graph-band is-branch"
                        style={{
                          left:
                            topology.branchNodes.length > 0
                              ? `${BRANCH_X / 10}%`
                              : "0%",
                          width:
                            topology.branchNodes.length > 0
                              ? `${BRANCH_W / 10}%`
                              : "0%",
                        }}
                      />
                      {topology.hasBoard ? (
                        <div
                          className="flow-graph-band is-board"
                          style={{
                            left: `${BOARD_X / 10}%`,
                            width: `${BOARD_W / 10}%`,
                          }}
                        />
                      ) : null}
                      <div
                        className="flow-graph-band is-converge"
                        style={{
                          left: `${topology.convergeBox.x / 10}%`,
                          width: `${topology.convergeBox.w / 10}%`,
                        }}
                      />

                      <svg
                        className="flow-graph-edges"
                        viewBox={`0 0 1000 ${topology.canvasHeight}`}
                        preserveAspectRatio="none"
                        aria-hidden="true"
                      >
                        {topology.edges.map((edge) => (
                          <path
                            key={edge.id}
                            d={edge.d}
                            className={cn(
                              "flow-edge",
                              `kind-${edge.kind}`,
                              edge.active && "is-active",
                            )}
                            data-flow-edge={edge.id}
                            data-edge-kind={edge.kind}
                            vectorEffect="non-scaling-stroke"
                          />
                        ))}
                      </svg>

                      {topology.rootNode ? (
                        <FlowNodeCard
                          node={
                            rootStatus &&
                            topology.rootNode.effectiveStatus !== rootStatus
                              ? {
                                  ...topology.rootNode,
                                  effectiveStatus: rootStatus,
                                }
                              : topology.rootNode
                          }
                          displayTitle={
                            topicByName.get(topology.rootNode.name)
                              ?.displayTitle
                          }
                          displaySummary={
                            topicByName.get(topology.rootNode.name)
                              ?.displaySummary
                          }
                          box={topology.rootBox}
                          selected={focusedTopic === topology.rootNode.name}
                          hovered={hoveredTopic === topology.rootNode.name}
                          straggler={false}
                          onSelect={onSelect}
                          onHover={setHoveredTopic}
                        />
                      ) : null}

                      {topology.branchNodes.map((node) => {
                        const box = topology.branchBoxes.get(node.name);
                        if (!box) return null;
                        const straggler = isStragglerNode(
                          node,
                          displayData.metrics.medianBranchDurationMs,
                        );
                        const branchTopic = topicByName.get(node.name);
                        return (
                          <FlowNodeCard
                            key={node.name}
                            node={node}
                            displayTitle={branchTopic?.displayTitle}
                            displaySummary={branchTopic?.displaySummary}
                            box={box}
                            selected={focusedTopic === node.name}
                            hovered={hoveredTopic === node.name}
                            straggler={straggler}
                            onSelect={onSelect}
                            onHover={setHoveredTopic}
                          />
                        );
                      })}

                      {topology.hasBoard && topology.boardBox ? (
                        <button
                          type="button"
                          className="flow-special-card is-board"
                          style={{
                            left: `${topology.boardBox.x / 10}%`,
                            width: `${topology.boardBox.w / 10}%`,
                            top: `${topology.boardBox.y}px`,
                            height: `${topology.boardBox.h}px`,
                          }}
                          data-flow-special="board"
                          aria-label="共享黑板 board.db"
                          onClick={() => {
                            const section =
                              typeof document !== "undefined"
                                ? document.getElementById(
                                    "flow-board-section",
                                  )
                                : null;
                            section?.scrollIntoView?.({
                              behavior: "smooth",
                              block: "start",
                            });
                          }}
                        >
                          <span className="flow-special-kicker">
                            共享黑板 board.db
                          </span>
                          <strong className="flow-special-value font-mono tabular">
                            {displayData.metrics.postsCount} posts
                          </strong>
                          <span className="flow-special-sub font-mono tabular">
                            tasks {displayData.metrics.tasksDone}/
                            {displayData.metrics.tasksTotal}
                          </span>
                          <span className="flow-special-foot">
                            {displayData.board.source} ·{" "}
                            {convergeState === "converged"
                              ? "已收敛"
                              : convergeState === "none"
                                ? "已归档"
                                : "进行中"}
                          </span>
                        </button>
                      ) : null}

                      <div
                        className="flow-special-card is-converge"
                        style={{
                          left: `${topology.convergeBox.x / 10}%`,
                          width: `${topology.convergeBox.w / 10}%`,
                          top: `${topology.convergeBox.y}px`,
                          height: `${topology.convergeBox.h}px`,
                        }}
                        data-flow-special="converge"
                      >
                        <span className="flow-special-kicker">
                          收口 Converge
                        </span>
                        <strong className="flow-special-value font-mono tabular">
                          {displayData.metrics.mergedCount} merged
                        </strong>
                        <span className="flow-special-sub font-mono tabular">
                          {displayData.metrics.nodeCount} nodes
                        </span>
                        <span className="flow-special-foot">
                          {convergeState === "converged"
                            ? "已收敛"
                            : displayData.metrics.runningCount > 0
                              ? "运行中"
                              : convergeState === "none"
                                ? "已归档"
                                : "待收口"}
                        </span>
                      </div>
                    </div>
                  </div>
                )}
              </section>
            ) : null}

            <FlowTimelineBoard
              displayData={displayData}
              topicByName={topicByName}
              windowInfo={windowInfo}
              lanes={lanes}
              focusedTopic={focusedTopic}
              hoveredTopic={hoveredTopic}
              highlightTopic={highlightTopic}
              boardHasContent={boardHasContent}
              boardKindFilter={boardKindFilter}
              taskTree={taskTree}
              threads={threads}
              expandedTasks={expandedTasks}
              expandedPosts={expandedPosts}
              setHoveredTopic={setHoveredTopic}
              setBoardKindFilter={setBoardKindFilter}
              onSelect={onSelect}
              handleSpanSelect={handleSpanSelect}
              toggleTask={toggleTask}
              togglePost={togglePost}
              resolveAuthor={resolveAuthor}
            />
          </>
        )}
      </div>
    </div>
  );
}

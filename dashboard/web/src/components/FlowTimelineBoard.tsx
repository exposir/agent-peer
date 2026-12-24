// [INPUT]: 依赖 ../lib/flow-topology、../lib/orchestration、../lib/format 与 ./FlowSubcomponents 的任务树和帖子卡片
// [OUTPUT]: 导出 FlowTimelineBoard（同步并发泳道甘特图 + 共享黑板任务树与消息线程双栏面板）
// [POS]: dashboard/web/src/components 的编排流下半区时序与黑板证据视图，由 FlowView 传入编排快照驱动
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { Bot, MessageSquare, Terminal } from "lucide-react";

import {
  BOARD_KIND_FILTERS,
  formatTickPct,
  timelineWindow,
  type BoardKindFilter,
} from "../lib/flow-topology";
import { formatDuration, statusTone } from "../lib/format";
import {
  buildReplyThreads,
  computeSpanGeometry,
  formatCostUsd,
  formatTokens,
  isStragglerNode,
  type TaskTreeNode,
} from "../lib/orchestration";
import { cn } from "../lib/utils";
import type {
  BoardEventTick,
  OrchestrationNode,
  OrchestrationPayload,
  TimelineSpan,
  TopicSummary,
} from "../types";
import { BoardPostCard, TaskTreeRows } from "./FlowSubcomponents";
import { Badge } from "./ui/primitives";

export function FlowTimelineBoard({
  displayData,
  topicByName,
  windowInfo,
  lanes,
  focusedTopic,
  hoveredTopic,
  highlightTopic,
  boardHasContent,
  boardKindFilter,
  taskTree,
  threads,
  expandedTasks,
  expandedPosts,
  setHoveredTopic,
  setBoardKindFilter,
  onSelect,
  handleSpanSelect,
  toggleTask,
  togglePost,
  resolveAuthor,
}: {
  displayData: OrchestrationPayload;
  topicByName: Map<string, TopicSummary>;
  windowInfo: ReturnType<typeof timelineWindow> | null;
  lanes: Array<{ name: string; node: OrchestrationNode | null; spans: TimelineSpan[] }>;
  focusedTopic: string | null;
  hoveredTopic: string | null;
  highlightTopic: string | null;
  boardHasContent: boolean;
  boardKindFilter: BoardKindFilter;
  taskTree: TaskTreeNode[];
  threads: ReturnType<typeof buildReplyThreads>;
  expandedTasks: Set<number>;
  expandedPosts: Set<number>;
  setHoveredTopic: (name: string | null) => void;
  setBoardKindFilter: (filter: BoardKindFilter) => void;
  onSelect: (name: string) => void;
  handleSpanSelect: (span: TimelineSpan) => void;
  toggleTask: (id: number) => void;
  togglePost: (seq: number) => void;
  resolveAuthor: (author: string | null | undefined, preferredTopic?: string | null) => string | null;
}) {
  const boardTickPct = (tick: BoardEventTick) =>
    windowInfo
      ? formatTickPct(tick.timeMs, windowInfo.startMs, windowInfo.durationMs)
      : 0;

  return (
    <>
            {windowInfo ? (
              <section
                className="flow-section flow-timeline-section"
                aria-label="同步并发泳道"
                data-flow-timeline
              >
                <header className="flow-section-head">
                  <div>
                    <h3>同步并发泳道</h3>
                    <span>
                      0s →{" "}
                      {formatDuration(windowInfo.durationMs / 1000)}
                    </span>
                  </div>
                  <span className="flow-section-meta font-mono tabular">
                    {displayData.timeline.length} spans · {lanes.length}{" "}
                    lanes
                  </span>
                </header>

                <div className="flow-timeline">
                  <div className="flow-timeline-ruler" data-flow-ruler>
                    <div className="flow-ruler-label" />
                    <div className="flow-ruler-track">
                      {[0, 0.25, 0.5, 0.75, 1].map((ratio, index) => (
                        <span
                          key={ratio}
                          className={cn(
                            "flow-ruler-tick",
                            index === 4 && "is-last",
                          )}
                          style={{ left: `${ratio * 100}%` }}
                        >
                          <span className="font-mono tabular">
                            {formatDuration(
                              (windowInfo.durationMs / 1000) * ratio,
                            )}
                          </span>
                        </span>
                      ))}
                      <div
                        className="flow-board-ticks"
                        aria-label="黑板事件刻度"
                      >
                        {(displayData.boardTicks || []).map((tick) => (
                          <button
                            key={`${tick.seq}-${tick.timeMs}`}
                            type="button"
                            className={cn(
                              "flow-board-tick",
                              `kind-${String(tick.kind || "").toLowerCase()}`,
                            )}
                            style={{
                              left: `${boardTickPct(tick)}%`,
                            }}
                            data-flow-tick={tick.seq}
                            data-tick-kind={tick.kind}
                            title={`#${tick.seq} ${tick.author} · ${tick.kind}\n${tick.preview}`}
                            aria-label={`黑板事件 #${tick.seq} ${tick.author} ${tick.kind}: ${tick.preview}`}
                          />
                        ))}
                      </div>
                    </div>
                  </div>

                  <div className="flow-lanes">
                    {lanes.length === 0 ? (
                      <div className="flow-empty-note">
                        该 Run 暂无轮次时间轴数据
                      </div>
                    ) : (
                      lanes.map((lane) => {
                        const node = lane.node;
                        const straggler = Boolean(
                          node &&
                            node.role === "branch" &&
                            isStragglerNode(
                              node,
                              displayData.metrics
                                .medianBranchDurationMs,
                            ),
                        );
                        const laneSelected = focusedTopic === lane.name;
                        const laneHovered = hoveredTopic === lane.name;
                        const laneDurationMs = node
                          ? node.durationMs ||
                            (node.runningElapsedSec || 0) * 1000
                          : lane.spans.reduce(
                              (max, span) =>
                                Math.max(max, span.durationMs || 0),
                              0,
                            );
                        return (
                          <div
                            key={lane.name}
                            className={cn(
                              "flow-lane",
                              laneSelected && "is-selected",
                              laneHovered && "is-hovered",
                              straggler && "is-straggler",
                            )}
                            data-flow-lane={lane.name}
                            data-lane-straggler={
                              straggler ? "true" : "false"
                            }
                            onMouseEnter={() => setHoveredTopic(lane.name)}
                            onMouseLeave={() => setHoveredTopic(null)}
                          >
                            <button
                              type="button"
                              className="flow-lane-label"
                              data-flow-lane-label={lane.name}
                              aria-label={`选择泳道 ${lane.name}`}
                              title={
                                topicByName.get(lane.name)?.displayTitle
                                  ? `${topicByName.get(lane.name)?.displayTitle}\n${lane.name}`
                                  : lane.name
                              }
                              onClick={() => onSelect(lane.name)}
                            >
                              <span
                                className={cn(
                                  "flow-status-dot",
                                  `tone-${statusTone(
                                    node?.status || "idle",
                                  )}`,
                                )}
                              />
                              <span
                                className={cn(
                                  "flow-lane-name",
                                  !topicByName.get(lane.name)?.displayTitle &&
                                    "font-mono",
                                )}
                              >
                                {topicByName.get(lane.name)?.displayTitle ||
                                  node?.label ||
                                  lane.name}
                              </span>
                              <span className="flow-lane-agent">
                                {node?.agent || "—"}
                              </span>
                              {straggler ? (
                                <span className="flow-straggler-tag">
                                  慢节点
                                </span>
                              ) : null}
                            </button>
                            <div className="flow-lane-track">
                              {lane.spans.map((span) => {
                                const geometry = computeSpanGeometry(
                                  span,
                                  windowInfo.startMs,
                                  windowInfo.durationMs,
                                );
                                const spanTitle = [
                                  span.label || span.topic,
                                  span.round > 0
                                    ? `round ${span.round}`
                                    : null,
                                  formatDuration(span.durationMs / 1000),
                                  formatTokens(span.tokens),
                                  formatCostUsd(span.costUsd),
                                  span.estimated ? "estimated" : null,
                                ]
                                  .filter(Boolean)
                                  .join(" · ");
                                return (
                                  <button
                                    key={span.id}
                                    type="button"
                                    className={cn(
                                      "flow-span",
                                      `is-${span.status}`,
                                      span.estimated && "is-estimated",
                                    )}
                                    style={{
                                      left: `${geometry.leftPct}%`,
                                      width: `${geometry.widthPct}%`,
                                    }}
                                    data-flow-span={span.id}
                                    data-span-status={span.status}
                                    data-span-topic={span.topic}
                                    title={spanTitle}
                                    aria-label={`轮次 ${span.label || span.topic} ${
                                      span.round > 0
                                        ? `round ${span.round}`
                                        : ""
                                    }`.trim()}
                                    onMouseEnter={() =>
                                      setHoveredTopic(span.topic)
                                    }
                                    onMouseLeave={() =>
                                      setHoveredTopic(null)
                                    }
                                    onClick={() => handleSpanSelect(span)}
                                  >
                                    <span className="flow-span-fill" />
                                    {span.status === "running" ? (
                                      <span className="flow-span-pulse" />
                                    ) : null}
                                    {geometry.widthPct >= 8 &&
                                    span.round > 0 ? (
                                      <span className="flow-span-label font-mono">
                                        {span.estimated ? "~" : ""}R
                                        {span.round}
                                      </span>
                                    ) : null}
                                  </button>
                                );
                              })}
                              {straggler && laneDurationMs > 0 ? (
                                <span
                                  className="flow-lane-tail font-mono tabular"
                                  data-flow-lane-tail={lane.name}
                                >
                                  {formatDuration(
                                    laneDurationMs / 1000,
                                  )}
                                </span>
                              ) : null}
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              </section>
            ) : null}

            {boardHasContent ? (
              <section
                id="flow-board-section"
                className="flow-section flow-board-section"
                aria-label="黑板协作"
                data-flow-board
              >
                <header className="flow-section-head">
                  <div>
                    <h3>黑板协作</h3>
                    <span>
                      board.db · {displayData.board.source} · head #
                      {displayData.board.head}
                    </span>
                  </div>
                  <span className="flow-section-meta font-mono tabular">
                    {displayData.board.posts.length} posts ·{" "}
                    {displayData.board.tasks.length} tasks
                  </span>
                </header>
                <div className="flow-board-grid">
                  {displayData.board.tasks.length > 0 ? (
                    <div className="flow-board-panel" data-flow-tasks>
                      <div className="flow-board-panel-head">
                        <h4>任务池 DAG</h4>
                        <span className="font-mono text-[10px] tabular text-[var(--subtle-foreground)]">
                          {displayData.metrics.tasksDone}/
                          {displayData.metrics.tasksTotal} done
                        </span>
                      </div>
                      <div className="flow-task-tree">
                        <TaskTreeRows
                          nodes={taskTree}
                          expandedTasks={expandedTasks}
                          onToggleTask={toggleTask}
                          resolveOwner={(owner) => resolveAuthor(owner)}
                          onSelect={onSelect}
                          activeTopic={highlightTopic}
                        />
                      </div>
                    </div>
                  ) : null}

                  {displayData.board.posts.length > 0 ? (
                    <div className="flow-board-panel" data-flow-posts>
                      <div className="flow-board-panel-head">
                        <h4>黑板消息线索</h4>
                        <div
                          className="flow-kind-filters"
                          role="group"
                          aria-label="黑板消息筛选"
                        >
                          {BOARD_KIND_FILTERS.map((item) => (
                            <button
                              key={item.id}
                              type="button"
                              className={cn(
                                "flow-kind-filter",
                                boardKindFilter === item.id && "is-active",
                              )}
                              aria-pressed={boardKindFilter === item.id}
                              data-flow-kind-filter={item.id}
                              onClick={() => setBoardKindFilter(item.id)}
                            >
                              {item.label}
                            </button>
                          ))}
                        </div>
                      </div>
                      {threads.length > 0 ? (
                        <div className="flow-thread-list">
                          {threads.map((thread) => (
                            <div
                              key={thread.root.seq}
                              className="flow-thread"
                              data-flow-thread={thread.root.seq}
                            >
                              <BoardPostCard
                                entry={thread.root}
                                depth={0}
                                expanded={expandedPosts.has(
                                  thread.root.seq,
                                )}
                                active={Boolean(
                                  highlightTopic &&
                                    resolveAuthor(
                                      thread.root.from,
                                      thread.root.topic,
                                    ) === highlightTopic,
                                )}
                                authorTarget={resolveAuthor(
                                  thread.root.from,
                                  thread.root.topic,
                                )}
                                onToggle={() =>
                                  togglePost(thread.root.seq)
                                }
                                onSelectAuthor={onSelect}
                              />
                              {thread.replies.map((reply) => (
                                <BoardPostCard
                                  key={reply.entry.seq}
                                  entry={reply.entry}
                                  depth={reply.depth}
                                  expanded={expandedPosts.has(
                                    reply.entry.seq,
                                  )}
                                  active={Boolean(
                                    highlightTopic &&
                                      resolveAuthor(
                                        reply.entry.from,
                                        reply.entry.topic,
                                      ) === highlightTopic,
                                  )}
                                  authorTarget={resolveAuthor(
                                    reply.entry.from,
                                    reply.entry.topic,
                                  )}
                                  onToggle={() =>
                                    togglePost(reply.entry.seq)
                                  }
                                  onSelectAuthor={onSelect}
                                />
                              ))}
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="flow-empty-note">
                          没有匹配「{boardKindFilter}」的黑板消息
                        </div>
                      )}
                    </div>
                  ) : null}
                </div>
              </section>
            ) : null}
    </>
  );
}

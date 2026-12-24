// [INPUT]: 依赖 ../hooks/use-log-stream 实时日志 SSE、../lib/live-progress 进展合成器与 ./InspectorTabs 的 TASK_STATUS_TONE
// [OUTPUT]: 导出 LiveTab 实时观测面板（主 Agent 全局实时进展、单节点最新进展卡、250 行渐进日志流与子进程终止入口）
// [POS]: dashboard/web/src/components 的详情抽屉核心实时执行视图，由 Inspector 在 Live 标签激活时挂载
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowUpRight,
  Brain,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Cpu,
  GitBranch,
  MessageSquare,
  Play,
  Radio,
  Square,
  Terminal,
  Wrench,
} from "lucide-react";

import type { LatestEventMap } from "../hooks/use-latest-events";
import { useLogStream } from "../hooks/use-log-stream";
import {
  eventCategory,
  formatBytes,
  formatDateTime,
  formatDuration,
  formatRelativeTime,
  statusLabel,
  statusTone,
  topicStatusLabel,
  topicStatusTone,
} from "../lib/format";
import {
  eventDetailMetrics,
  eventExpansionKey,
} from "../lib/inspector-fold";
import {
  buildSingleTopicLiveProgress,
  type FamilyLiveProgress,
} from "../lib/live-progress";
import { cn } from "../lib/utils";
import type { RawEvent, TopicSummary, Turn } from "../types";
import { TASK_STATUS_TONE } from "./InspectorTabs";
import { Badge, Button, EmptyState, MicroLabel } from "./ui/primitives";

const EVENT_ICONS = {
  thinking: Brain,
  tool: Wrench,
  text: MessageSquare,
  error: AlertCircle,
  other: Terminal,
};


function EventRow({
  event,
  eventId,
  expanded,
  onToggle,
}: {
  event: RawEvent;
  eventId: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  const category = eventCategory(event.kind);
  const Icon = EVENT_ICONS[category];
  const detailMetrics = eventDetailMetrics(event.detail);
  const detailId = `log-event-detail-${eventId}`;
  return (
    <div
      className={cn("log-event", `is-${category}`)}
      data-live-event
      data-long-event={detailMetrics.long ? "true" : "false"}
      data-expanded={detailMetrics.long ? String(expanded) : "true"}
    >
      <span className="log-event-kind">
        <Icon className="h-3 w-3" />
        {event.kind || "event"}
      </span>
      <div className="min-w-0 flex-1">
        {event.title && <div className="log-event-title">{event.title}</div>}
        {event.detail && (
          <div
            id={detailId}
            className={cn(
              "log-event-detail",
              detailMetrics.long && !expanded && "is-collapsed",
            )}
          >
            {event.detail}
          </div>
        )}
        {event.detail && detailMetrics.long && (
          <button
            type="button"
            className="log-event-toggle"
            aria-expanded={expanded}
            aria-label={`${expanded ? "收起" : "展开"}长事件 ${event.seq ?? eventId}`}
            aria-controls={detailId}
            onClick={onToggle}
            data-live-event-toggle
          >
            {expanded
              ? "收起"
              : `展开全部（${Math.max(1, detailMetrics.lines)} 行）`}
          </button>
        )}
      </div>
      <span className="log-event-seq font-mono tabular">{event.seq ?? "·"}</span>
    </div>
  );
}


function shortBranchLabel(name: string, parentName?: string | null) {
  if (parentName) {
    const prefix = `${parentName}.`;
    if (name.startsWith(prefix) && name.length > prefix.length) {
      return name.slice(prefix.length);
    }
  }
  const lastDot = name.lastIndexOf(".");
  if (lastDot > 0 && lastDot < name.length - 1) {
    return name.slice(lastDot + 1);
  }
  return name;
}

const LIVE_DOM_WINDOW_STEP = 250;

export function LiveTab({
  topic,
  rounds,
  turns,
  latestEvents,
  familyProgress,
  parentTopic,
  onDrill,
  onRequestKill,
}: {
  topic: TopicSummary;
  rounds: { logFile: string; round: number; mtime: string | null; logBytes: number }[];
  turns: Turn[];
  latestEvents?: LatestEventMap;
  familyProgress: FamilyLiveProgress | null;
  parentTopic: TopicSummary | null;
  onDrill: (name: string) => void;
  onRequestKill: (pid: number, command: string) => void;
}) {
  const initialFile = rounds.at(-1)?.logFile || null;
  const [file, setFile] = useState(initialFile);
  const [autoScroll, setAutoScroll] = useState(true);
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  const [expandedEventKeys, setExpandedEventKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const [renderLimit, setRenderLimit] = useState(LIVE_DOM_WINDOW_STEP);
  const hasFamily = Boolean(familyProgress && familyProgress.descendants.length > 0);
  const defaultRawExpanded =
    !hasFamily ||
    topic.status === "running" ||
    topic.status === "stalled" ||
    topic.status === "deadlock" ||
    !familyProgress?.hasActiveDescendants;
  const [rawSectionOpen, setRawSectionOpen] = useState(defaultRawExpanded);
  const previousTopic = useRef(topic.name);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const streamEnabled = Boolean(file) && (!hasFamily || rawSectionOpen);
  const { log, status, error } = useLogStream(topic.name, file, streamEnabled);

  useEffect(() => {
    const topicChanged = previousTopic.current !== topic.name;
    previousTopic.current = topic.name;
    if (topicChanged) {
      setRawSectionOpen(defaultRawExpanded);
    }
    const availableFiles = rounds.map((round) => round.logFile);
    const latestFile = availableFiles.at(-1) || null;
    if (topicChanged || !file || !availableFiles.includes(file)) {
      setFile(latestFile);
    }
  }, [defaultRawExpanded, file, rounds, topic.name]);

  useEffect(() => {
    if (!autoScroll || !scrollRef.current) return;
    scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [autoScroll, log.events.length]);

  useEffect(() => {
    setExpandedEventKeys(new Set());
    setRenderLimit(LIVE_DOM_WINDOW_STEP);
  }, [file, topic.name]);

  const singleProgress = useMemo(
    () =>
      buildSingleTopicLiveProgress(topic, {
        latestEvent: latestEvents?.[topic.name] || null,
        logEvents: log.events,
        turns,
      }),
    [latestEvents, log.events, topic, turns],
  );

  const eventRows = useMemo(
    () =>
      log.events.map((event, index) => {
        const eventId = eventExpansionKey(event, index);
        return {
          event,
          eventId,
          metrics: eventDetailMetrics(event.detail),
        };
      }),
    [log.events],
  );
  const longEventRows = eventRows.filter((row) => row.metrics.long);
  const hiddenEarlierCount = Math.max(0, eventRows.length - renderLimit);
  const visibleEventRows =
    hiddenEarlierCount > 0 ? eventRows.slice(-renderLimit) : eventRows;
  const allLongEventsExpanded =
    longEventRows.length > 0 &&
    longEventRows.every((row) => expandedEventKeys.has(row.eventId));

  function scrollToBottom() {
    const element = scrollRef.current;
    if (element) element.scrollTop = element.scrollHeight;
    setAwayFromBottom(false);
    setAutoScroll(true);
  }

  function onLogScroll() {
    const element = scrollRef.current;
    if (!element) return;
    const distance =
      element.scrollHeight - element.scrollTop - element.clientHeight;
    const atBottom = distance <= 32;
    setAwayFromBottom(!atBottom);
    if (atBottom) {
      setAutoScroll(true);
    } else {
      setAutoScroll(false);
    }
  }

  function toggleLongEvents() {
    setExpandedEventKeys((current) => {
      const next = new Set(current);
      for (const row of longEventRows) {
        if (allLongEventsExpanded) {
          next.delete(row.eventId);
        } else {
          next.add(row.eventId);
        }
      }
      return next;
    });
  }

  const rawLogPanel = rounds.length ? (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5" data-live-raw-panel>
      <div className="live-toolbar">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Radio
            className={cn(
              "h-3.5 w-3.5",
              status === "live" ? "text-[var(--green)]" : "text-[var(--amber)]",
            )}
          />
          <span className="text-[11px] font-medium">
            {status === "live" ? "Live stream" : "Reconnecting"}
          </span>
          <span className="font-mono text-[10px] tabular text-[var(--subtle-foreground)]">
            {formatBytes(log.offset)}
          </span>
        </div>
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
          {longEventRows.length > 0 && (
            <Button
              size="xs"
              variant="ghost"
              onClick={toggleLongEvents}
              data-live-action="toggle-long"
            >
              {allLongEventsExpanded ? (
                <ChevronsDownUp className="h-3 w-3" />
              ) : (
                <ChevronsUpDown className="h-3 w-3" />
              )}
              {allLongEventsExpanded ? "收起长日志" : "展开长日志"}
            </Button>
          )}
          <select
            aria-label="选择轮次日志"
            className="h-7 max-w-[180px] rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] px-2 font-mono text-[10.5px]"
            value={file || ""}
            onChange={(event) => setFile(event.target.value)}
          >
            {rounds.map((round) => (
              <option key={round.logFile} value={round.logFile}>
                {round.logFile}
              </option>
            ))}
          </select>
          <Button
            size="xs"
            variant={autoScroll ? "secondary" : "ghost"}
            onClick={() => setAutoScroll((value) => !value)}
          >
            Auto scroll
          </Button>
        </div>
      </div>

      {error && (
        <div className="inline-error">
          <AlertCircle className="h-3.5 w-3.5" />
          {error}
        </div>
      )}

      {!autoScroll && awayFromBottom && (
        <button
          type="button"
          className="back-to-bottom"
          onClick={scrollToBottom}
        >
          回到底部
        </button>
      )}

      <div
        ref={scrollRef}
        className="log-stream scroll-stable"
        onScroll={onLogScroll}
      >
        {log.events.length ? (
          <>
            {hiddenEarlierCount > 0 ? (
              <div className="px-1 py-1.5 text-center">
                <Button
                  size="xs"
                  variant="ghost"
                  data-live-load-earlier
                  onClick={() =>
                    setRenderLimit((prev) => prev + LIVE_DOM_WINDOW_STEP)
                  }
                >
                  显示更早的 {Math.min(hiddenEarlierCount, LIVE_DOM_WINDOW_STEP)} /{" "}
                  {hiddenEarlierCount} 条事件
                </Button>
              </div>
            ) : null}
            {visibleEventRows.map((row, index) => (
              <EventRow
                key={`${row.eventId}-${hiddenEarlierCount + index}`}
                event={row.event}
                eventId={row.eventId}
                expanded={
                  !row.metrics.long || expandedEventKeys.has(row.eventId)
                }
                onToggle={() =>
                  setExpandedEventKeys((current) => {
                    const next = new Set(current);
                    if (next.has(row.eventId)) {
                      next.delete(row.eventId);
                    } else {
                      next.add(row.eventId);
                    }
                    return next;
                  })
                }
              />
            ))}
          </>
        ) : (
          <EmptyState
            title="等待事件"
            description={
              log.awaitingSnapshot
                ? "日志轮转后正在等待新快照。"
                : "轮次已连接，尚未解析到可展示事件。"
            }
          />
        )}
      </div>
    </div>
  ) : null;

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      {familyProgress ? (
        <section
          className="live-progress-card is-global"
          aria-label="全局实时进展"
          data-live-global-progress
        >
          <div className="live-progress-head">
            <div className="live-progress-title-group">
              <span
                className={cn(
                  "live-pulse-dot",
                  `tone-${statusTone(familyProgress.effectiveStatus)}`,
                  familyProgress.hasActiveDescendants && "is-live",
                )}
              />
              <MicroLabel>全局实时进展</MicroLabel>
              <Badge tone={statusTone(familyProgress.effectiveStatus)} mono>
                {statusLabel(familyProgress.effectiveStatus)}
              </Badge>
            </div>
            <span className="font-mono text-[10.5px] tabular text-[var(--muted-foreground)]">
              {familyProgress.tasksSummary
                ? `任务 ${familyProgress.tasksSummary.proved}/${familyProgress.tasksSummary.total}`
                : `子路 ${familyProgress.counts.done}/${familyProgress.counts.total}`}
              {" · "}
              {familyProgress.completionPct}%
            </span>
          </div>

          <p className="live-progress-headline" data-live-global-headline>
            {familyProgress.headline}
          </p>

          <div className="live-progress-bar" aria-hidden="true">
            <span
              className={cn(
                "live-progress-bar-fill",
                `tone-${statusTone(familyProgress.effectiveStatus)}`,
              )}
              style={{
                width: `${Math.max(
                  familyProgress.hasActiveDescendants ? 12 : 0,
                  familyProgress.completionPct,
                )}%`,
              }}
            />
          </div>

          <div className="live-progress-kpis">
            {familyProgress.counts.running > 0 ? (
              <Badge tone="green" mono>
                运行中 {familyProgress.counts.running}
              </Badge>
            ) : null}
            {familyProgress.counts.attention > 0 ? (
              <Badge tone="red" mono>
                异常 {familyProgress.counts.attention}
              </Badge>
            ) : null}
            {familyProgress.counts.timedOut > 0 ? (
              <Badge tone="amber" mono>
                超时 {familyProgress.counts.timedOut}
              </Badge>
            ) : null}
            {familyProgress.counts.interrupted > 0 ? (
              <Badge tone="neutral" mono>
                已中断 {familyProgress.counts.interrupted}
              </Badge>
            ) : null}
            {familyProgress.counts.unmerged > 0 ? (
              <Badge tone="amber" mono>
                待合并 {familyProgress.counts.unmerged}
              </Badge>
            ) : null}
            <Badge tone="neutral" mono>
              已完成 {familyProgress.counts.done}/{familyProgress.counts.total}
            </Badge>
            {familyProgress.recentBoard.length > 0 ? (
              <Badge tone="blue" mono>
                黑板 {topic.boardSummary?.posts ?? familyProgress.recentBoard.length} posts
              </Badge>
            ) : null}
          </div>

          <div className="live-family-list" data-live-family-list>
            {familyProgress.descendants.map((node) => {
              const title =
                node.topic.displayTitle ||
                shortBranchLabel(node.topic.name, node.parentName);
              return (
                <button
                  key={node.topic.name}
                  type="button"
                  className={cn(
                    "live-family-row",
                    node.isActive && "is-active",
                    node.isAttention && "is-attention",
                  )}
                  data-live-family-node={node.topic.name}
                  data-depth={node.depth}
                  onClick={() => onDrill(node.topic.name)}
                >
                  <div className="live-family-row-top">
                    <span
                      className={cn(
                        "live-pulse-dot",
                        `tone-${topicStatusTone(node.topic)}`,
                        node.topic.status === "running" && "is-live",
                      )}
                    />
                    {node.depth > 1 ? (
                      <span className="live-depth-pill font-mono tabular">
                        L{node.depth}
                      </span>
                    ) : null}
                    <span className="live-family-name" title={node.topic.name}>
                      {title}
                    </span>
                    <span className="live-family-meta font-mono tabular">
                      {node.topic.agent ? (
                        <span className="text-[var(--subtle-foreground)]">
                          {node.topic.agent}
                        </span>
                      ) : null}
                      {node.elapsedSec != null ? (
                        <span>{formatDuration(node.elapsedSec)}</span>
                      ) : node.topic.updatedAt ? (
                        <span>{formatRelativeTime(node.topic.updatedAt)}</span>
                      ) : null}
                      <Badge tone={topicStatusTone(node.topic)} mono>
                        {topicStatusLabel(node.topic)}
                      </Badge>
                    </span>
                  </div>
                  <div className="live-family-activity">
                    {node.liveAction && node.isActive ? (
                      <span
                        className={cn(
                          "live-action-pill font-mono",
                          `tone-${node.liveAction.tone}`,
                        )}
                      >
                        {node.liveAction.badge}
                      </span>
                    ) : null}
                    <span className="truncate">{node.progressText}</span>
                    <ArrowUpRight className="ml-auto h-3 w-3 shrink-0 text-[var(--subtle-foreground)]" />
                  </div>
                </button>
              );
            })}
          </div>

          {familyProgress.tasksSummary ? (
            <div className="live-subblock" data-live-tasks>
              <div className="live-subblock-head">
                <MicroLabel>共享任务池（DAG）</MicroLabel>
                <span className="font-mono text-[10px] tabular text-[var(--subtle-foreground)]">
                  {familyProgress.tasksSummary.proved}/{familyProgress.tasksSummary.total} proved
                  {familyProgress.tasksSummary.claimed > 0
                    ? ` · ${familyProgress.tasksSummary.claimed} 进行中`
                    : ""}
                  {familyProgress.tasksSummary.blocked > 0
                    ? ` · ${familyProgress.tasksSummary.blocked} 待前置`
                    : ""}
                </span>
              </div>
              <div className="live-task-list">
                {familyProgress.tasksSummary.items.slice(0, 6).map(({ task, blockedBy }) => (
                  <div
                    key={task.id}
                    className="live-task-row"
                    data-live-task-id={task.id}
                  >
                    <span className="font-mono text-[10px] tabular text-[var(--muted-foreground)]">
                      T#{task.id}
                    </span>
                    <Badge
                      tone={
                        blockedBy.length > 0
                          ? "amber"
                          : (TASK_STATUS_TONE[task.status] ?? "neutral")
                      }
                      mono
                    >
                      {blockedBy.length > 0 ? "blocked" : task.status}
                    </Badge>
                    {task.dependsOn && task.dependsOn.length > 0 ? (
                      <span
                        className="font-mono text-[9.5px] tabular text-[var(--subtle-foreground)]"
                        data-live-task-deps={task.dependsOn.join(",")}
                      >
                        after {task.dependsOn.map((id) => `#${id}`).join(",")}
                      </span>
                    ) : null}
                    <span className="min-w-0 flex-1 truncate text-[11px] text-[var(--foreground)]">
                      {task.title}
                    </span>
                    {task.owner ? (
                      <span className="font-mono text-[10px] text-[var(--subtle-foreground)]">
                        @{task.owner}
                      </span>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {familyProgress.recentBoard.length > 0 ? (
            <div className="live-subblock" data-live-board-recent>
              <div className="live-subblock-head">
                <MicroLabel>最新黑板动态</MicroLabel>
                <span className="font-mono text-[10px] tabular text-[var(--subtle-foreground)]">
                  最近 {familyProgress.recentBoard.length} 条
                </span>
              </div>
              <div className="live-board-list">
                {familyProgress.recentBoard.map((entry) => (
                  <div
                    key={`${entry.seq}-${entry.time}`}
                    className="live-board-row"
                    data-live-board-entry={entry.seq}
                  >
                    <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-[var(--subtle-foreground)]">
                      <span className="font-mono tabular text-[var(--foreground)]">
                        #{entry.seq}
                      </span>
                      <span className="font-medium text-[var(--foreground)]">
                        {entry.from}
                      </span>
                      <Badge tone="neutral" mono>
                        {entry.kind}
                      </Badge>
                      {entry.time ? (
                        <span className="ml-auto font-mono tabular">
                          {entry.time}
                        </span>
                      ) : null}
                    </div>
                    <p className="live-board-text">{entry.text}</p>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </section>
      ) : (
        <section
          className="live-progress-card is-single"
          aria-label="最新进展"
          data-live-latest-progress
        >
          <div className="live-progress-head">
            <div className="live-progress-title-group">
              <span
                className={cn(
                  "live-pulse-dot",
                  `tone-${topicStatusTone(topic)}`,
                  topic.status === "running" && "is-live",
                )}
              />
              <MicroLabel>最新进展</MicroLabel>
              {singleProgress.phaseLabel ? (
                <Badge tone={topicStatusTone(topic)} mono>
                  {singleProgress.phaseLabel}
                </Badge>
              ) : null}
              {singleProgress.elapsedSec != null ? (
                <span className="font-mono text-[10px] tabular text-[var(--muted-foreground)]">
                  {formatDuration(singleProgress.elapsedSec)}
                </span>
              ) : null}
            </div>
            {parentTopic ? (
              <button
                type="button"
                className="live-parent-link"
                data-live-parent-link={parentTopic.name}
                onClick={() => onDrill(parentTopic.name)}
              >
                <GitBranch className="h-3 w-3" />
                <span className="truncate">
                  主任务：{parentTopic.displayTitle || parentTopic.name}
                </span>
              </button>
            ) : null}
          </div>

          <p className="live-progress-headline" data-live-latest-headline>
            {singleProgress.liveAction && singleProgress.isActive ? (
              <span
                className={cn(
                  "live-action-pill mr-1.5 font-mono",
                  `tone-${singleProgress.liveAction.tone}`,
                )}
              >
                {singleProgress.liveAction.badge}
              </span>
            ) : null}
            {singleProgress.headline}
          </p>

          {singleProgress.lastOutput ? (
            <p className="live-progress-subline" data-live-latest-output>
              <span className="font-mono text-[9.5px] uppercase text-[var(--subtle-foreground)]">
                最近输出
              </span>
              {" · "}
              {singleProgress.lastOutput}
            </p>
          ) : null}
        </section>
      )}

      {topic.running?.children.length ? (
        <section className="inspector-subsection">
          <div className="subsection-head">
            <MicroLabel>child processes</MicroLabel>
            <span className="font-mono text-[10px] tabular text-[var(--subtle-foreground)]">
              {topic.running.children.length}
            </span>
          </div>
          <div className="process-list">
            {topic.running.children.map((child) => (
              <div className="process-row" key={child.pid}>
                <Cpu className="h-3 w-3 text-[var(--subtle-foreground)]" />
                <span className="font-mono tabular text-[11px]">PID {child.pid}</span>
                <span className="process-command" title={child.command}>
                  {child.command}
                </span>
                <Button
                  size="xs"
                  variant="danger"
                  onClick={() => onRequestKill(child.pid, child.command)}
                >
                  终止
                </Button>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {hasFamily ? (
        rounds.length ? (
          <section className="live-raw-collapsible" data-live-parent-raw-section>
            <button
              type="button"
              className="live-raw-toggle"
              aria-expanded={rawSectionOpen}
              onClick={() => setRawSectionOpen((open) => !open)}
              data-live-parent-raw-toggle
            >
              {rawSectionOpen ? (
                <ChevronDown className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 shrink-0" />
              )}
              <span>主话题自身原始日志</span>
              <span className="ml-auto font-mono text-[10px] tabular text-[var(--subtle-foreground)]">
                {rounds.length} 轮
              </span>
            </button>
            {rawSectionOpen ? (
              <div className="mt-2 flex min-h-[260px] flex-col gap-2.5">
                {rawLogPanel}
              </div>
            ) : null}
          </section>
        ) : (
          <p className="live-anchor-footnote" data-live-anchor-footnote>
            主锚点无自身原始日志，以上实时汇总全部 {familyProgress?.counts.total ?? 0} 路子 Agent 与共享黑板动态；点击任意子项即可下钻查看原始流。
          </p>
        )
      ) : rawLogPanel ? (
        rawLogPanel
      ) : (
        <p className="live-anchor-footnote" data-live-no-raw-footnote>
          当前话题尚无 raw/00N-agent.log 原始日志，轮次启动后将自动实时接入。
        </p>
      )}
    </div>
  );
}

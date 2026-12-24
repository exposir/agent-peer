import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  horizontalListSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  AlertCircle,
  ArrowUpRight,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Coins,
  Copy,
  Cpu,
  ExternalLink,
  GitBranch,
  LockKeyholeOpen,
  LoaderCircle,
  Maximize2,
  MessageSquare,
  Minimize2,
  Pin,
  PinOff,
  Play,
  Radio,
  Sparkles,
  Square,
  Terminal,
  TriangleAlert,
  Wrench,
  X,
} from "lucide-react";

import { useLogStream } from "../hooks/use-log-stream";
import type { LatestEventMap } from "../hooks/use-latest-events";
import { useTopicDetail } from "../hooks/use-topic-detail";
import { useTopicCloseActions } from "../hooks/use-topic-close-actions";
import { ensureTopicSummaries, killChild } from "../lib/api";
import {
  displayValue,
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
  defaultTurnExpansion,
  eventDetailMetrics,
  eventExpansionKey,
  reconcileTurnExpansion,
  summarizeTurn,
  textMetrics,
  turnExpansionKey,
} from "../lib/inspector-fold";
import { buildScopeLookup, resolveTopicHost } from "../lib/host-scope";
import {
  defaultInspectorTab,
  orderInspectorTabs,
  type InspectorTab,
} from "../lib/inspector";
import {
  buildFamilyLiveProgress,
  buildSingleTopicLiveProgress,
  type FamilyLiveProgress,
} from "../lib/live-progress";
import { formatCostUsd, formatTokens } from "../lib/orchestration";
import { cn, errorMessage } from "../lib/utils";
import { useDashboardStore, type NavTransition } from "../store/use-dashboard-store";
import { useToastStore } from "../store/use-toast-store";
import type {
  BoardEntry,
  BoardTask,
  PeerState,
  Plan,
  RawEvent,
  ScopeState,
  TopicSummary,
  Turn,
} from "../types";
import { ConfirmDialog } from "./ui/dialogs";
const FlowView = lazy(() =>
  import("./FlowView").then((module) => ({ default: module.FlowView })),
);
import {
  Badge,
  Button,
  EmptyState,
  IconButton,
  MicroLabel,
  type BadgeTone,
} from "./ui/primitives";

type PendingOperation = { type: "kill"; pid: number; command: string };

const TAB_LABEL_MAP: Record<InspectorTab, string> = {
  live: "Live",
  flow: "编排",
  transcript: "Transcript",
  plan: "Plan",
  branches: "Branches",
};

function SortableInspectorTab({
  id,
  label,
  active,
  count,
  onSelect,
}: {
  id: InspectorTab;
  label: string;
  active: boolean;
  count: string | number | null;
  onSelect: () => void;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id });

  return (
    <button
      ref={setNodeRef}
      type="button"
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
      }}
      {...attributes}
      {...listeners}
      role="tab"
      data-inspector-tab={id}
      data-dragging={isDragging ? "true" : undefined}
      aria-selected={active}
      title={`点击切换到 ${label}，左右拖动可调整顺序`}
      className={cn(
        "inspector-tab",
        active && "is-active",
        isDragging && "is-dragging",
      )}
      onClick={() => {
        if (!isDragging) onSelect();
      }}
    >
      {label}
      {count !== null ? (
        <span className="tab-count font-mono tabular">{count}</span>
      ) : null}
    </button>
  );
}

const EVENT_ICONS = {
  thinking: Brain,
  tool: Wrench,
  text: MessageSquare,
  error: AlertCircle,
  other: Terminal,
};

const PEER_STATE_META: Record<PeerState, { label: string; tone: BadgeTone }> = {
  waiting: { label: "等待中", tone: "neutral" },
  needs_you: { label: "需要你", tone: "amber" },
  verified: { label: "已验证", tone: "green" },
  merged: { label: "已合并", tone: "green" },
  closed: { label: "已关闭", tone: "neutral" },
};

const TASK_STATUS_TONE: Record<string, BadgeTone> = {
  open: "neutral",
  claimed: "amber",
  proved: "green",
  refuted: "red",
  split: "neutral",
};

function BoardSection({
  entries,
  tasks = [],
}: {
  entries: BoardEntry[];
  tasks?: BoardTask[];
}) {
  return (
    <section
      className="inspector-subsection"
      aria-label="共享看板（board）"
      data-board-section
    >
      <div className="subsection-head">
        <MicroLabel>共享看板（board）</MicroLabel>
        <span className="font-mono text-[10px] tabular text-[var(--subtle-foreground)]">
          {entries.length}
          {tasks.length > 0 ? ` · ${tasks.length} tasks` : ""}
        </span>
      </div>
      {tasks.length > 0 && (
        <div className="mb-2 flex flex-col gap-1" data-board-tasks>
          {tasks.map((task) => (
            <div
              key={task.id}
              className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-muted)] px-2 py-1 text-[11px]"
              data-board-task
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-mono tabular text-[var(--foreground)]">
                  T#{task.id}
                </span>
                <Badge tone={TASK_STATUS_TONE[task.status] ?? "neutral"} mono>
                  {task.status}
                </Badge>
                {task.parentId ? (
                  <span className="font-mono text-[10px] text-[var(--subtle-foreground)]">
                    ← T#{task.parentId}
                  </span>
                ) : null}
                <span className="font-medium text-[var(--foreground)]">
                  {task.title}
                </span>
                {task.owner ? (
                  <span className="font-mono text-[10px] text-[var(--subtle-foreground)]">
                    @{task.owner}
                  </span>
                ) : null}
              </div>
              {task.verifyCmd ? (
                <div
                  className="mt-0.5 flex min-w-0 items-center gap-1 font-mono text-[10px] text-[var(--subtle-foreground)]"
                  data-board-task-verify
                  title={
                    task.verifyCwd
                      ? `${task.verifyCmd}\n${task.verifyCwd}`
                      : task.verifyCmd
                  }
                >
                  <Terminal className="h-2.5 w-2.5 shrink-0" />
                  <code className="truncate">{task.verifyCmd}</code>
                </div>
              ) : null}
              {task.result ? (
                <div
                  className="mt-0.5 line-clamp-2 whitespace-pre-wrap break-words text-[10px] text-[var(--muted-foreground)]"
                  data-board-task-result
                  title={task.result}
                >
                  {task.result}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      )}
      <div className="flex flex-col gap-1.5">
        {entries.map((entry, index) => (
          <div
            key={`${entry.seq}-${index}`}
            className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-[11px]"
            data-board-entry
          >
            <div className="flex flex-wrap items-center gap-1.5 text-[var(--subtle-foreground)]">
              <span className="font-mono tabular text-[var(--foreground)]">
                #{entry.seq}
              </span>
              <span className="font-medium text-[var(--foreground)]">
                {entry.from}
              </span>
              <Badge tone="neutral" mono>
                {entry.kind}
              </Badge>
              {entry.replyTo ? (
                <span className="font-mono text-[10px]">re:#{entry.replyTo}</span>
              ) : null}
              {entry.taskId ? (
                <span className="font-mono text-[10px]">T#{entry.taskId}</span>
              ) : null}
              {entry.time && (
                <span className="font-mono text-[10px] tabular">{entry.time}</span>
              )}
            </div>
            <div className="mt-1 whitespace-pre-wrap break-words text-[var(--muted-foreground)]">
              {entry.text}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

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

function TranscriptTab({ turns }: { turns: Turn[] }) {
  const [expandedByTurn, setExpandedByTurn] = useState(() =>
    defaultTurnExpansion(turns),
  );
  const [copiedTurn, setCopiedTurn] = useState<number | null>(null);

  useEffect(() => {
    setExpandedByTurn((current) =>
      reconcileTurnExpansion(turns, current),
    );
  }, [turns]);

  useEffect(() => {
    if (copiedTurn === null) return;
    const timer = window.setTimeout(() => setCopiedTurn(null), 1400);
    return () => window.clearTimeout(timer);
  }, [copiedTurn]);

  const allExpanded = turns.every(
    (turn) => expandedByTurn[turnExpansionKey(turn)] ?? true,
  );
  const allCollapsed = turns.every(
    (turn) => !(expandedByTurn[turnExpansionKey(turn)] ?? true),
  );

  function setAll(expanded: boolean) {
    setExpandedByTurn(
      Object.fromEntries(
        turns.map((turn) => [turnExpansionKey(turn), expanded]),
      ),
    );
  }

  async function copyTurn(event: React.MouseEvent, turn: Turn) {
    event.stopPropagation();
    const text = `#${turn.index} ${turn.who} ${turn.timestamp}\n\n${turn.body}`;
    try {
      await navigator.clipboard?.writeText(text);
      setCopiedTurn(turn.index);
    } catch {
      // Clipboard access can be denied in a sandboxed renderer.
    }
  }

  return (
    <div className="space-y-2">
      <div className="transcript-toolbar" data-transcript-toolbar>
        <span className="transcript-count">
          <strong className="font-mono tabular">{turns.length}</strong> 轮对话
        </span>
        <div className="transcript-actions">
          <Button
            size="xs"
            variant="ghost"
            disabled={allCollapsed}
            onClick={() => setAll(false)}
            data-transcript-action="collapse-all"
          >
            <ChevronsDownUp className="h-3 w-3" />
            全部折叠
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={allExpanded}
            onClick={() => setAll(true)}
            data-transcript-action="expand-all"
          >
            <ChevronsUpDown className="h-3 w-3" />
            全部展开
          </Button>
        </div>
      </div>

      <div className="turns-list">
        {turns.map((turn) => {
          const key = turnExpansionKey(turn);
          const expanded = expandedByTurn[key] ?? true;
          const metrics = textMetrics(turn.body);
          const preview = summarizeTurn(turn.body) || "（空轮次）";
          const contentId = `transcript-turn-${key}`;
          return (
            <article
              key={key}
              className={cn("turn-card", expanded && "is-expanded")}
              data-turn-card
              data-turn-index={turn.index}
              data-expanded={String(expanded)}
            >
              <header className="turn-card-header">
                <button
                  type="button"
                  className="turn-toggle"
                  aria-expanded={expanded}
                  aria-controls={contentId}
                  aria-label={`${expanded ? "折叠" : "展开"}第 #${turn.index} 轮`}
                  onClick={() =>
                    setExpandedByTurn((current) => ({
                      ...current,
                      [key]: !(current[key] ?? true),
                    }))
                  }
                  data-turn-toggle
                >
                  {expanded ? (
                    <ChevronDown className="h-3 w-3 shrink-0" />
                  ) : (
                    <ChevronRight className="h-3 w-3 shrink-0" />
                  )}
                  <span className="turn-index font-mono tabular">#{turn.index}</span>
                  <span className="turn-who">{turn.who}</span>
                  <span className="turn-size font-mono tabular">
                    {metrics.lines} 行 · {metrics.chars} 字
                  </span>
                  <span className="turn-timestamp font-mono tabular">
                    {turn.timestamp}
                  </span>
                </button>
                <IconButton
                  label={`复制第 #${turn.index} 轮`}
                  size="xs"
                  variant="ghost"
                  className="turn-copy"
                  onClick={(event) => void copyTurn(event, turn)}
                >
                  {copiedTurn === turn.index ? (
                    <Check className="h-3 w-3" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                </IconButton>
              </header>
              <div id={contentId} className="turn-card-content">
                {expanded ? (
                  <pre className="turn-body">{turn.body}</pre>
                ) : (
                  <p className="turn-preview" data-turn-preview>
                    {preview}
                  </p>
                )}
              </div>
            </article>
          );
        })}
      </div>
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

function LiveTab({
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

function PlanTab({ plan }: { plan: Plan }) {
  const hasStructuredNodes = plan.nodes.length > 0;
  const [rawExpanded, setRawExpanded] = useState(!hasStructuredNodes);
  const previousStructuredState = useRef(hasStructuredNodes);
  const rawMetrics = textMetrics(plan.raw);

  useEffect(() => {
    if (previousStructuredState.current === hasStructuredNodes) return;
    previousStructuredState.current = hasStructuredNodes;
    setRawExpanded(!hasStructuredNodes);
  }, [hasStructuredNodes]);

  return (
    <div className="space-y-3">
      {plan.nodes.length > 0 && (
        <div className="plan-table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Node</th><th>Task</th><th>Agent</th><th>Deps</th><th>Status</th>
              </tr>
            </thead>
            <tbody>
              {plan.nodes.map((node) => (
                <tr key={node.node}>
                  <td className="font-mono tabular">{node.node}</td>
                  <td>{node.task}</td>
                  <td>{node.agent}</td>
                  <td className="font-mono">{node.deps}</td>
                  <td>{node.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {plan.decisions.length > 0 && (
        <section className="inspector-subsection">
          <div className="subsection-head"><MicroLabel>decisions</MicroLabel></div>
          {plan.decisions.map((decision, index) => (
            <div key={`${decision}-${index}`} className="decision-row">{decision}</div>
          ))}
        </section>
      )}
      {plan.raw && (
        <section className="plan-raw-panel">
          <button
            type="button"
            className="plan-raw-toggle"
            aria-expanded={rawExpanded}
            aria-controls="inspector-plan-raw"
            onClick={() => setRawExpanded((value) => !value)}
            data-plan-raw-toggle
          >
            {rawExpanded ? (
              <ChevronDown className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 shrink-0" />
            )}
            <span className="plan-raw-label">原始 plan.md</span>
            <span className="plan-raw-meta font-mono tabular">
              {rawMetrics.lines} 行
            </span>
          </button>
          {rawExpanded && (
            <pre
              id="inspector-plan-raw"
              className="terminal-output whitespace-pre-wrap font-mono text-[11px] leading-5 text-[var(--code-fg)]"
              data-plan-raw
            >
              {plan.raw}
            </pre>
          )}
        </section>
      )}
    </div>
  );
}

export function Inspector({
  topics,
  scopes,
  latestEvents,
  selectedTopic,
  highlightedTopic,
  parentPaneTopic,
  paneDepth = 0,
  drillNonce = 0,
  navTransition,
  routeNav,
  paneRole = "primary",
  overviewGeneratedAt,
  wide = false,
  onToggleWide,
  onSelect,
  onDrill,
  onRefresh,
  onCollapse,
  closeLabel = "收起检视器",
}: {
  topics: TopicSummary[];
  scopes?: ScopeState[];
  latestEvents?: LatestEventMap;
  selectedTopic: string | null;
  highlightedTopic?: string | null;
  parentPaneTopic?: string | null;
  paneDepth?: number;
  drillNonce?: number;
  navTransition?: NavTransition;
  routeNav?: ReactNode;
  paneRole?: "primary" | "drilled";
  overviewGeneratedAt?: string | null;
  wide?: boolean;
  onToggleWide?: () => void;
  onSelect: (name: string) => void;
  onDrill?: (name: string) => void;
  onRefresh: () => void;
  onCollapse: () => void;
  closeLabel?: string;
}) {
  const drillTo = onDrill || onSelect;
  const [tab, setTab] = useState<InspectorTab>("live");
  const activeTopic = useRef<string | null>(null);
  const manualTab = useRef(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const layerMemoryRef = useRef<
    Map<string, { tab: InspectorTab; scrollTop: number }>
  >(new Map());
  const currentLayerKeyRef = useRef<string | null>(null);
  const pendingRestoreScrollRef = useRef<number | null>(null);
  const [pending, setPending] = useState<PendingOperation | null>(null);
  const [busy, setBusy] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const notify = useToastStore((state) => state.notify);
  const pinnedTopicNames = useDashboardStore((state) => state.pinnedTopicNames);
  const togglePinnedTopic = useDashboardStore((state) => state.togglePinnedTopic);
  const inspectorTabOrder = useDashboardStore((state) => state.inspectorTabOrder);
  const moveInspectorTab = useDashboardStore((state) => state.moveInspectorTab);
  const orderedTabs = useMemo(
    () => orderInspectorTabs(inspectorTabOrder),
    [inspectorTabOrder],
  );
  const tabSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  function handleTabDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    moveInspectorTab(active.id as InspectorTab, over.id as InspectorTab);
  }
  const { detail, loading, error, reload } = useTopicDetail(selectedTopic);
  const closeActions = useTopicCloseActions(() => {
    reload();
    onRefresh();
  });
  const summary = topics.find((topic) => topic.name === selectedTopic) || null;
  const topic = detail?.topic
    ? { ...detail.topic, ...(summary || {}) }
    : summary;
  const scopeLookup = useMemo(() => buildScopeLookup(scopes), [scopes]);
  const hostInfo = useMemo(
    () => (topic && !topic.parent ? resolveTopicHost(topic, scopeLookup) : null),
    [scopeLookup, topic],
  );
  const branches = useMemo(() => {
    if (!topic) return [];
    const names = new Set(topic.branches);
    return topics.filter(
      (item) => item.parent === topic.name || names.has(item.name),
    );
  }, [topic, topics]);
  const familyProgress = useMemo(
    () =>
      topic
        ? buildFamilyLiveProgress(
            topic,
            topics,
            latestEvents,
            detail?.boardTasks,
            detail?.boardEntries,
          )
        : null,
    [detail?.boardEntries, detail?.boardTasks, latestEvents, topic, topics],
  );
  const parentTopic = useMemo(
    () =>
      topic?.parent
        ? topics.find((item) => item.name === topic.parent) || null
        : null,
    [topic?.parent, topics],
  );
  const hasActiveDescendants = Boolean(familyProgress?.hasActiveDescendants);
  const familySignature = useMemo(() => {
    if (!topic) return overviewGeneratedAt ?? null;
    const rootName = topic.parent || topic.name;
    const parts: string[] = [];
    for (const item of topics) {
      if (item.name === rootName || item.parent === rootName) {
        parts.push(
          `${item.name}:${item.status}:${item.updatedAt ?? ""}:${item.turns}:${item.boardSummary?.posts ?? 0}:${item.boardSummary?.tasksDone ?? 0}`,
        );
      }
    }
    return parts.length > 0 ? parts.join("|") : (overviewGeneratedAt ?? null);
  }, [overviewGeneratedAt, topic, topics]);

  const topicBranchCount = topic?.branches?.length ?? 0;
  const parentSummary = parentPaneTopic
    ? topics.find((item) => item.name === parentPaneTopic) || null
    : null;
  const sameFamilyAsParent = Boolean(
    topic &&
      parentPaneTopic &&
      (topic.name === parentPaneTopic ||
        parentSummary?.parent === topic.name ||
        (topic.parent && topic.parent === parentSummary?.parent)),
  );
  const transitionSeq = navTransition?.seq ?? drillNonce;
  const transitionKind = navTransition?.kind ?? "push";
  const layerKey = topic ? `${paneDepth}:${topic.name}` : null;
  const slotKey = topic
    ? paneRole === "drilled" || navTransition
      ? `${topic.name}@${paneDepth}:${transitionSeq}`
      : topic.name
    : null;

  useEffect(() => {
    if (!topic || !slotKey || !layerKey) {
      activeTopic.current = null;
      currentLayerKeyRef.current = null;
      manualTab.current = false;
      return;
    }
    if (activeTopic.current !== slotKey) {
      // Snapshot outgoing layer scroll before switching
      if (currentLayerKeyRef.current && bodyRef.current) {
        const existing = layerMemoryRef.current.get(currentLayerKeyRef.current);
        if (existing) {
          existing.scrollTop = bodyRef.current.scrollTop;
        }
      }
      activeTopic.current = slotKey;
      currentLayerKeyRef.current = layerKey;

      const remembered =
        transitionKind === "restore"
          ? layerMemoryRef.current.get(layerKey)
          : undefined;
      if (remembered) {
        manualTab.current = true;
        pendingRestoreScrollRef.current = remembered.scrollTop;
        setTab(remembered.tab);
      } else {
        manualTab.current = false;
        pendingRestoreScrollRef.current = 0;
        setTab(
          defaultInspectorTab(topic, detail, {
            role: paneRole,
            sameFamilyAsParent,
            hasActiveDescendants,
          }),
        );
      }
      return;
    }
    if (!manualTab.current) {
      setTab(
        defaultInspectorTab(topic, detail, {
          role: paneRole,
          sameFamilyAsParent,
          hasActiveDescendants,
        }),
      );
    }
  }, [
    detail,
    hasActiveDescendants,
    layerKey,
    paneRole,
    sameFamilyAsParent,
    slotKey,
    topic?.hasBoard,
    topic?.hasPlan,
    topic?.name,
    topic?.parent,
    topic?.status,
    topicBranchCount,
    transitionKind,
  ]);

  // Persist current layer's active tab in memory (bounded to 64 layers)
  useEffect(() => {
    if (!layerKey) return;
    const map = layerMemoryRef.current;
    const prev = map.get(layerKey);
    map.delete(layerKey);
    map.set(layerKey, {
      tab,
      scrollTop: bodyRef.current?.scrollTop ?? prev?.scrollTop ?? 0,
    });
    if (map.size > 64) {
      const oldest = map.keys().next().value;
      if (oldest) map.delete(oldest);
    }
  }, [layerKey, tab]);

  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const targetScroll = pendingRestoreScrollRef.current ?? 0;
    pendingRestoreScrollRef.current = null;
    if (targetScroll > 0 && typeof window.requestAnimationFrame === "function") {
      const frame = window.requestAnimationFrame(() => {
        if (bodyRef.current) bodyRef.current.scrollTop = targetScroll;
      });
      return () => window.cancelAnimationFrame(frame);
    }
    el.scrollTop = targetScroll;
  }, [tab, slotKey]);

  async function executeOperation() {
    if (!pending || !topic || busy) return;
    setBusy(true);
    try {
      const result = await killChild(topic.name, pending.pid);
      notify(result.message || `已终止 PID ${pending.pid}`, "success");
      setPending(null);
      reload();
      onRefresh();
    } catch (operationError) {
      notify(errorMessage(operationError), "error");
    } finally {
      setBusy(false);
    }
  }

  async function triggerAiResummary() {
    if (!topic || summarizing) return;
    setSummarizing(true);
    try {
      const res = await ensureTopicSummaries([topic.name], true);
      if (res.enabled) {
        notify("已触发 AI 重新总结，稍候自动刷新", "info");
      } else {
        notify("当前未启用 AI 总结服务", "info");
      }
    } catch (summaryError) {
      notify(errorMessage(summaryError), "error");
    } finally {
      setSummarizing(false);
    }
  }

  if (!topic) {
    return (
      <aside className="inspector is-empty">
        <div className="inspector-empty">
          <span className="inspector-empty-icon">
            <ArrowUpRight className="h-5 w-5" />
          </span>
          <h2>选择一个话题</h2>
          <p>拖动卡片整理看板，点击卡片或托盘菜单查看实时现场。</p>
        </div>
      </aside>
    );
  }

  const isPinned = pinnedTopicNames.includes(topic.name);
  const active = topic.status === "running" || topic.status === "stalled";
  const deadlocked = topic.status === "deadlock";
  const openOperation =
    pending?.type === "kill"
      ? {
          title: "终止子进程",
          description: `将向 PID ${pending.pid} 发送 SIGTERM。`,
          detail: pending.command,
          label: "确认终止",
        }
      : null;

  return (
    <aside className="inspector" data-inspector-topic={topic.name}>
      <header className="inspector-header">
        <div className="inspector-kicker">
          <span className="text-[var(--muted-foreground)]">peer://topics</span>
          <span>/</span>
          <span className="truncate">{topic.name}</span>
        </div>
        <div className="inspector-title-row">
          <div className="inspector-title-lead">
            {routeNav}
            <div className="min-w-0 flex-1">
              <h1
                className="inspector-title"
                title={
                  topic.displayTitle
                    ? `${topic.displayTitle}\n${topic.name}`
                    : topic.name
                }
              >
                {topic.displayTitle || topic.name}
              </h1>
              {topic.displaySummary ? (
                <p
                  className="inspector-summary-line"
                  title={
                    topic.summarySource === "ai" && topic.summaryModel
                      ? `${topic.displaySummary}\n（AI 总结 · ${topic.summaryModel}）`
                      : topic.displaySummary
                  }
                  data-inspector-summary
                >
                  {topic.displaySummary}
                </p>
              ) : null}
              <div className="inspector-badges">
              {(() => {
                const useEffective =
                  familyProgress &&
                  familyProgress.hasActiveDescendants &&
                  topic.status === "idle";
                const badgeTone = useEffective
                  ? statusTone(familyProgress.effectiveStatus)
                  : topicStatusTone(topic);
                const badgeLabel = useEffective
                  ? statusLabel(familyProgress.effectiveStatus)
                  : topicStatusLabel(topic);
                return (
                  <Badge tone={badgeTone} mono>
                    {badgeLabel}
                  </Badge>
                );
              })()}
              {familyProgress && familyProgress.counts.running > 0 ? (
                <Badge
                  tone="green"
                  mono
                  data-inspector-active-children
                >
                  {familyProgress.counts.running}/{familyProgress.counts.total} 子路运行中
                </Badge>
              ) : null}
              {topic.metaMissing && topic.status !== "running" && (
                <Badge tone="amber">meta 缺失</Badge>
              )}
              {topic.quotaFallbackCount > 0 && (
                <Badge tone="amber" mono>
                  ↓ quota {topic.quotaFallbackCount}
                </Badge>
              )}
              {topic.peerState && (
                <Badge
                  tone={PEER_STATE_META[topic.peerState]?.tone ?? "neutral"}
                  mono
                  title={`peerState: ${topic.peerState}`}
                >
                  {topic.peerState}
                  {PEER_STATE_META[topic.peerState]
                    ? ` · ${PEER_STATE_META[topic.peerState].label}`
                    : ""}
                </Badge>
              )}
              {topic.worktreeBranch && (
                <Badge
                  tone="blue"
                  mono
                  title={topic.worktreePath || topic.worktreeBranch}
                >
                  <GitBranch className="h-3 w-3" />
                  worktree {topic.worktreeBranch}
                </Badge>
              )}
              </div>
            </div>
          </div>
          <div className="inspector-actions">
            {onToggleWide ? (
              <IconButton
                label={wide ? "还原检视器宽度" : "加宽检视器看编排"}
                active={wide}
                data-inspector-action="toggle-wide"
                onClick={onToggleWide}
              >
                {wide ? (
                  <Minimize2 className="h-3.5 w-3.5" />
                ) : (
                  <Maximize2 className="h-3.5 w-3.5" />
                )}
              </IconButton>
            ) : null}
            <IconButton
              label={summarizing ? "正在触发 AI 总结" : "AI 重新总结"}
              disabled={summarizing}
              onClick={() => void triggerAiResummary()}
            >
              <Sparkles className={cn("h-3.5 w-3.5", summarizing && "animate-pulse")} />
            </IconButton>
            <IconButton
              label={isPinned ? "取消置顶" : "置顶关注"}
              active={isPinned}
              onClick={() => togglePinnedTopic(topic.name)}
            >
              {isPinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
            </IconButton>
            {deadlocked && (
              <Button
                variant="danger"
                size="xs"
                onClick={() => closeActions.requestTopicClose(topic)}
                data-inspector-action="clear-deadlock"
              >
                <LockKeyholeOpen className="h-3 w-3" />
                清理残留锁
              </Button>
            )}
            {active && (
              <Button
                variant="danger"
                size="xs"
                onClick={() => closeActions.requestTopicClose(topic)}
                data-inspector-action="stop-round"
              >
                <Square className="h-3 w-3" />
                停轮
              </Button>
            )}
            <IconButton label={closeLabel} onClick={onCollapse}>
              <X className="h-3.5 w-3.5" />
            </IconButton>
          </div>
        </div>

        <div className="inspector-meta-grid">
          <span><MicroLabel>agent</MicroLabel>{displayValue(topic.agent, "—")}</span>
          <span><MicroLabel>repo</MicroLabel>{displayValue(topic.repoName, "—")}</span>
          <span><MicroLabel>session</MicroLabel>{displayValue(topic.session, "—")}</span>
          <span><MicroLabel>updated</MicroLabel>{formatRelativeTime(topic.updatedAt)}</span>
          {hostInfo ? (
            <span className="inspector-meta-wide" data-inspector-host={hostInfo.shortLabel}>
              <MicroLabel>host</MicroLabel>
              {hostInfo.label}
            </span>
          ) : null}
          <span className="inspector-meta-wide"><MicroLabel>cwd</MicroLabel>{displayValue(topic.cwd, "—")}</span>
        </div>

        {topic.usage &&
        (topic.usage.totalTokens > 0 ||
          topic.usage.costUsd > 0 ||
          topic.usage.turns > 0) ? (
          <div
            className="inspector-usage"
            data-inspector-usage
            title={`turns ${topic.usage.turns} · input ${topic.usage.inputTokens} · output ${topic.usage.outputTokens} · cache read ${topic.usage.cacheReadTokens} · cache write ${topic.usage.cacheWriteTokens} · cost $${topic.usage.costUsd.toFixed(4)}`}
          >
            <span className="inspector-usage-label">
              <MicroLabel>
                <Coins className="mr-1 inline h-2.5 w-2.5" />
                usage
              </MicroLabel>
            </span>
            <span className="inspector-usage-item">
              <strong className="font-mono tabular">
                {formatTokens(topic.usage.totalTokens)}
              </strong>{" "}
              tok
            </span>
            <span className="inspector-usage-item">
              <strong className="font-mono tabular">
                {formatCostUsd(topic.usage.costUsd)}
              </strong>{" "}
              cost
            </span>
            <span className="inspector-usage-item">
              cache{" "}
              <strong className="font-mono tabular">
                {formatTokens(topic.usage.cacheReadTokens)}↓ /{" "}
                {formatTokens(topic.usage.cacheWriteTokens)}↑
              </strong>
            </span>
          </div>
        ) : null}
      </header>

      <DndContext
        sensors={tabSensors}
        collisionDetection={closestCenter}
        onDragEnd={handleTabDragEnd}
      >
        <SortableContext
          items={orderedTabs}
          strategy={horizontalListSortingStrategy}
        >
          <nav
            className="inspector-tabs"
            aria-label="Inspector tabs"
            role="tablist"
          >
            {orderedTabs.map((tabId) => {
              const count =
                tabId === "live"
                  ? familyProgress?.counts.active
                    ? `${familyProgress.counts.active}`
                    : detail?.rounds.length
                      ? detail.rounds.length
                      : null
                  : tabId === "flow" && (branches.length > 0 || topic.parent)
                    ? branches.length > 0
                      ? branches.length + 1
                      : "↑"
                    : tabId === "transcript" && detail?.turns.length
                      ? detail.turns.length
                      : tabId === "branches" && branches.length
                        ? branches.length
                        : null;
              return (
                <SortableInspectorTab
                  key={tabId}
                  id={tabId}
                  label={TAB_LABEL_MAP[tabId]}
                  active={tab === tabId}
                  count={count}
                  onSelect={() => {
                    manualTab.current = true;
                    setTab(tabId);
                  }}
                />
              );
            })}
          </nav>
        </SortableContext>
      </DndContext>

      <div
        ref={bodyRef}
        className="inspector-body scroll-stable"
        onScroll={(event) => {
          if (!currentLayerKeyRef.current) return;
          const entry = layerMemoryRef.current.get(currentLayerKeyRef.current);
          if (entry) {
            entry.scrollTop = event.currentTarget.scrollTop;
          }
        }}
      >
        {tab === "flow" ? (
          <Suspense
            fallback={
              <div className="inspector-loading">
                <LoaderCircle className="h-4 w-4 animate-spin" />
                正在加载编排视图…
              </div>
            }
          >
            <FlowView
              topics={topics}
              selectedTopic={topic.name}
              highlightedTopic={highlightedTopic}
              overviewGeneratedAt={familySignature}
              onSelect={drillTo}
            />
          </Suspense>
        ) : loading && !detail ? (
          <div className="inspector-loading">
            <LoaderCircle className="h-4 w-4 animate-spin" />
            正在读取话题详情…
          </div>
        ) : error && !detail ? (
          <div className="inspector-error">
            <AlertCircle className="h-4 w-4" />
            <span>{error}</span>
            <Button size="xs" onClick={reload}>重试</Button>
          </div>
        ) : tab === "live" ? (
          <LiveTab
            key={topic.name}
            topic={topic}
            rounds={detail?.rounds || []}
            turns={detail?.turns || []}
            latestEvents={latestEvents}
            familyProgress={familyProgress}
            parentTopic={parentTopic}
            onDrill={drillTo}
            onRequestKill={(pid, command) => setPending({ type: "kill", pid, command })}
          />
        ) : tab === "transcript" ? (
          <div className="space-y-3">
            {detail?.turns.length ? (
              <TranscriptTab key={topic.name} turns={detail.turns} />
            ) : (
              <EmptyState title="暂无 transcript" description="查询 transcript.md 后仍未发现轮次。" />
            )}
            {paneRole !== "drilled" &&
            (detail?.boardEntries?.length || detail?.boardTasks?.length) ? (
              <BoardSection
                entries={detail.boardEntries ?? []}
                tasks={detail.boardTasks ?? []}
              />
            ) : null}
          </div>
        ) : tab === "plan" ? (
          detail?.plan?.nodes.length || detail?.plan?.raw ? (
            <PlanTab key={topic.name} plan={detail.plan} />
          ) : (
            <EmptyState title="暂无编排计划" description="topic 目录下没有 plan.md 或可解析节点。" />
          )
        ) : (
          <div className="space-y-3">
            <section className="inspector-subsection">
              <div className="subsection-head">
                <MicroLabel>lineage</MicroLabel>
              </div>
              <div className="lineage-row">
                <span>parent</span>
                {topic.parent ? (
                  <button type="button" onClick={() => drillTo(topic.parent!)}>
                    <GitBranch className="h-3 w-3" />
                    {topic.parent}
                    <ExternalLink className="h-3 w-3" />
                  </button>
                ) : (
                  <span className="text-[var(--subtle-foreground)]">主话题</span>
                )}
              </div>
              <div className="branch-list">
                {branches.length ? (
                  branches.map((branch) => (
                    <button
                      type="button"
                      key={branch.name}
                      className="branch-row"
                      onClick={() => drillTo(branch.name)}
                    >
                      <GitBranch className="h-3.5 w-3.5" />
                      <span className="min-w-0 flex-1 truncate">{branch.name}</span>
                      <Badge tone={topicStatusTone(branch)} mono>
                        {topicStatusLabel(branch)}
                      </Badge>
                    </button>
                  ))
                ) : (
                  <span className="text-[11px] text-[var(--subtle-foreground)]">无子分支</span>
                )}
              </div>
            </section>
          </div>
        )}
      </div>

      {openOperation && (
        <ConfirmDialog
          open={Boolean(pending)}
          title={openOperation.title}
          description={openOperation.description}
          detail={openOperation.detail}
          confirmLabel={openOperation.label}
          danger
          busy={busy}
          onCancel={() => setPending(null)}
          onConfirm={() => void executeOperation()}
        />
      )}
      {closeActions.dialog && (
        <ConfirmDialog
          open
          title={closeActions.dialog.title}
          description={closeActions.dialog.description}
          detail={closeActions.dialog.detail}
          confirmLabel={closeActions.dialog.confirmLabel}
          danger
          busy={closeActions.busy}
          onCancel={closeActions.cancel}
          onConfirm={closeActions.confirm}
        />
      )}
    </aside>
  );
}

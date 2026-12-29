// [INPUT]: 依赖 @dnd-kit/sortable、lucide-react、../lib/format（含 shortModelName）、../lib/hierarchy 与 ./ui/primitives
// [OUTPUT]: 导出 memo 化的 TopicCard 话题卡片（展示 AI 标题摘要、含 agent · model 的元信息芯片、主从聚合计数、needs_you 徽标、内联实时尾事件、子分支折叠列表与快捷操作）
// [POS]: dashboard/web/src/components 的高频看板卡片单元，通过包含 topic.model 的浅比较精细备忘避免无关话题更新触发重绘
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  memo,
  type KeyboardEventHandler,
  type PointerEventHandler,
} from "react";
import {
  Bot,
  ChevronDown,
  ChevronRight,
  CircleStop,
  Clock3,
  Coins,
  Cpu,
  FolderGit2,
  GitBranch,
  GripVertical,
  LockKeyholeOpen,
  Pin,
  PinOff,
  Radio,
  TriangleAlert,
  Waypoints,
} from "lucide-react";

import type { LatestEventMap } from "../hooks/use-latest-events";
import type { BoardColumnId } from "../lib/board";
import {
  formatDuration,
  formatRelativeTime,
  shortModelName,
  statusLabel,
  statusTone,
  topicStatusLabel,
  topicStatusTone,
  truncateMiddle,
} from "../lib/format";
import { shortChildLabel, type TopicFamilyRollup } from "../lib/hierarchy";
import { formatCostUsd, formatTokens } from "../lib/orchestration";
import { cn } from "../lib/utils";
import { useDashboardStore } from "../store/use-dashboard-store";
import type { RawEvent, TopicSummary } from "../types";
import { Badge, IconButton } from "./ui/primitives";

const MAX_COLLAPSED_CHILDREN_ROWS = 6;

export interface TopicCardProps {
  topic: TopicSummary;
  columnId: BoardColumnId;
  hostLabel?: string | null;
  latestEvent?: RawEvent | null;
  latestEvents?: LatestEventMap;
  family?: TopicFamilyRollup;
  matchedDescendants?: Set<string>;
  selected: boolean;
  selectedTopic?: string | null;
  pinned: boolean;
  onSelect: (name: string) => void;
  onSelectChild?: (rootName: string, childName: string, fullPath?: string[]) => void;
  onTogglePin: (name: string) => void;
  onRequestClose: (topic: TopicSummary) => void;
}

function timeLabel(topic: TopicSummary, family?: TopicFamilyRollup) {
  const effectiveStatus = family?.effectiveStatus || topic.status;
  if (effectiveStatus === "deadlock") {
    if (topic.deadlock) {
      return `锁已建 ${formatDuration(topic.deadlock.lockAgeSec)}`;
    }
    const firstDeadlock = family?.descendants.find(
      (child) => child.status === "deadlock" && child.deadlock,
    );
    if (firstDeadlock?.deadlock) {
      return `锁已建 ${formatDuration(firstDeadlock.deadlock.lockAgeSec)}`;
    }
    return formatRelativeTime(family?.latestUpdatedAt || topic.updatedAt);
  }
  if (effectiveStatus === "stalled") {
    if (topic.running) {
      return `日志 ${formatDuration(topic.running.lastLogAgeSec)} 未动`;
    }
    const firstStalled = family?.descendants.find(
      (child) => child.status === "stalled" && child.running,
    );
    if (firstStalled?.running) {
      return `日志 ${formatDuration(firstStalled.running.lastLogAgeSec)} 未动`;
    }
    return formatRelativeTime(family?.latestUpdatedAt || topic.updatedAt);
  }
  if (effectiveStatus === "running") {
    const elapsed =
      family && family.maxRunningElapsedSec !== null
        ? family.maxRunningElapsedSec
        : topic.running?.elapsedSec;
    return formatDuration(elapsed);
  }
  return formatRelativeTime(family?.latestUpdatedAt || topic.updatedAt);
}

function childSummaryLine(family: TopicFamilyRollup): string {
  const { counts } = family;
  const parts: string[] = [`${counts.total} 个子 Agent`];
  if (counts.attention > 0) parts.push(`${counts.attention} 异常`);
  if (counts.running > 0) parts.push(`${counts.running} 运行中`);
  if (counts.unmerged > 0) parts.push(`${counts.unmerged} 待合入`);
  if (counts.failed > 0) parts.push(`${counts.failed} 失败`);
  if (
    counts.attention === 0 &&
    counts.running === 0 &&
    counts.unmerged === 0 &&
    counts.failed === 0 &&
    counts.merged > 0
  ) {
    parts.push(`${counts.merged} 已合入`);
  }
  return parts.join(" · ");
}

function childMetricLabel(child: TopicSummary): string {
  if (child.status === "deadlock") return "残留锁";
  if (child.status === "stalled") return "卡住";
  if (child.status === "running") {
    if (child.running?.phase === "queue_resources") return "排队中";
    return formatDuration(child.running?.elapsedSec);
  }
  if (child.status === "unmerged") return "待合入";
  if (child.status === "failed") return topicStatusLabel(child);
  if (child.usage && child.usage.costUsd > 0) {
    return formatCostUsd(child.usage.costUsd);
  }
  return formatRelativeTime(child.updatedAt);
}

export const TopicCard = memo(function TopicCard({
  topic,
  columnId,
  hostLabel,
  latestEvent,
  latestEvents,
  family,
  matchedDescendants,
  selected,
  selectedTopic,
  pinned,
  onSelect,
  onSelectChild,
  onTogglePin,
  onRequestClose,
}: TopicCardProps) {
  const expandedOverride = useDashboardStore(
    (state) => state.familyExpandOverrides[topic.name],
  );
  const showAllChildren = Boolean(
    useDashboardStore((state) => state.familyShowAll[topic.name]),
  );
  const setFamilyExpanded = useDashboardStore(
    (state) => state.setFamilyExpanded,
  );
  const setFamilyShowAll = useDashboardStore((state) => state.setFamilyShowAll);
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: `topic:${columnId}:${topic.name}`,
    data: {
      type: "topic",
      topicName: topic.name,
      status: family?.effectiveStatus || topic.status,
      columnId,
    },
  });
  const pointerDown = listeners?.onPointerDown as
    | PointerEventHandler<HTMLElement>
    | undefined;
  const keyboardDown = listeners?.onKeyDown as
    | KeyboardEventHandler<HTMLButtonElement>
    | undefined;

  const hasFamilyChildren = Boolean(family && family.descendants.length > 0);
  const effectiveStatus = family?.effectiveStatus || topic.status;
  const familyUsage = hasFamilyChildren ? family?.usage : topic.usage;
  const liveProcCount = hasFamilyChildren
    ? family?.totalRunningProcs || 0
    : topic.running?.children.length || 0;

  const hasSelectedDescendant = Boolean(
    hasFamilyChildren &&
      selectedTopic &&
      family?.descendants.some((child) => child.name === selectedTopic),
  );
  const defaultExpanded = Boolean(
    hasFamilyChildren &&
      family &&
      (family.counts.running > 0 ||
        family.counts.attention > 0 ||
        family.counts.unmerged > 0 ||
        (matchedDescendants && matchedDescendants.size > 0) ||
        hasSelectedDescendant),
  );
  const childrenExpanded =
    expandedOverride !== undefined ? expandedOverride : defaultExpanded;

  const eventText = latestEvent
    ? latestEvent.title || latestEvent.detail || latestEvent.kind
    : null;
  const needsYou = Boolean(
    (topic.peerState === "needs_you" && topic.status !== "merged") ||
      family?.descendants.some(
        (child) => child.peerState === "needs_you" && child.status !== "merged",
      ),
  );

  const allChildren = family?.descendants || [];
  const visibleChildren =
    showAllChildren || allChildren.length <= MAX_COLLAPSED_CHILDREN_ROWS
      ? allChildren
      : allChildren.slice(0, MAX_COLLAPSED_CHILDREN_ROWS);
  const hiddenChildrenCount = allChildren.length - visibleChildren.length;

  return (
    <article
      ref={setNodeRef}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
        opacity: isDragging ? 0.35 : 1,
      }}
      className={cn(
        "topic-card",
        selected && "is-selected",
        hasSelectedDescendant && !selected && "has-selected-child",
        effectiveStatus === "deadlock" && "tone-deadlock",
        effectiveStatus === "stalled" && "tone-stalled",
      )}
      data-topic-card={topic.name}
      data-family-children={hasFamilyChildren ? allChildren.length : undefined}
      tabIndex={0}
      aria-label={`打开话题 ${topic.name}`}
      onKeyDown={(event) => {
        if (
          event.target === event.currentTarget &&
          (event.key === "Enter" || event.key === " ")
        ) {
          event.preventDefault();
          onSelect(topic.name);
        }
      }}
      onClick={() => {
        if (!isDragging) onSelect(topic.name);
      }}
    >
      <div className="topic-card-head">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {effectiveStatus === "running" &&
            topic.running?.phase !== "queue_resources" && (
              <span className="running-pulse" />
            )}
          <Badge
            tone={
              effectiveStatus === "running" &&
              topic.running?.phase === "queue_resources"
                ? "blue"
                : effectiveStatus === topic.status
                  ? topicStatusTone(topic)
                  : statusTone(effectiveStatus)
            }
            mono
          >
            {(effectiveStatus === "deadlock" ||
              effectiveStatus === "stalled") && (
              <TriangleAlert className="h-2.5 w-2.5" />
            )}
            {effectiveStatus === "running" &&
            topic.running?.phase === "queue_resources"
              ? topic.running.uses.length
                ? `等资源 ${topic.running.uses.join(",")}`
                : "排队等资源"
              : effectiveStatus === topic.status
                ? topicStatusLabel(topic)
                : statusLabel(effectiveStatus)}
          </Badge>
          {needsYou ? (
            <Badge tone="amber" mono data-peer-state="needs_you">
              需要你
            </Badge>
          ) : null}
          {effectiveStatus === "running" &&
          topic.running?.outputMode === "buffered" &&
          !hasFamilyChildren ? (
            <Badge tone="neutral" mono>
              非流式
            </Badge>
          ) : null}
          {hasFamilyChildren && family && family.counts.running > 0 ? (
            <Badge tone="green" mono>
              {family.counts.running}/{family.counts.total} 子Agent
            </Badge>
          ) : null}
          {hasFamilyChildren &&
          family &&
          family.counts.attention > 0 &&
          effectiveStatus !== "running" ? (
            <Badge tone="red" mono>
              {family.counts.attention}/{family.counts.total} 异常
            </Badge>
          ) : null}
          {hasFamilyChildren &&
          family &&
          family.counts.failed > 0 &&
          effectiveStatus !== "failed" ? (
            <Badge tone="red" mono>
              {family.counts.failed} 失败
            </Badge>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {(topic.status === "deadlock" ||
            topic.status === "stalled" ||
            topic.status === "running") && (
            <IconButton
              label={
                topic.status === "deadlock"
                  ? `清理残留锁 ${topic.name}`
                  : `停止轮次 ${topic.name}`
              }
              size="xs"
              variant="ghost"
              className="topic-close-action"
              onClick={(event) => {
                event.stopPropagation();
                onRequestClose(topic);
              }}
              onPointerDown={(event) => event.stopPropagation()}
            >
              {topic.status === "deadlock" ? (
                <LockKeyholeOpen className="h-3 w-3" />
              ) : (
                <CircleStop className="h-3 w-3" />
              )}
            </IconButton>
          )}
          <IconButton
            label={pinned ? "取消置顶" : "置顶关注"}
            size="xs"
            active={pinned}
            onClick={(event) => {
              event.stopPropagation();
              onTogglePin(topic.name);
            }}
            onPointerDown={(event) => event.stopPropagation()}
          >
            {pinned ? (
              <PinOff className="h-3 w-3" />
            ) : (
              <Pin className="h-3 w-3" />
            )}
          </IconButton>
          <button
            type="button"
            className="drag-handle"
            aria-label={`拖拽 ${topic.name}`}
            onClick={(event) => event.stopPropagation()}
            {...attributes}
            onPointerDown={pointerDown}
            onKeyDown={keyboardDown}
          >
            <GripVertical className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div
        className={cn(
          "topic-card-title",
          topic.displayTitle && "is-human-title",
        )}
        title={
          topic.displayTitle
            ? `${topic.displayTitle}\n${topic.name}`
            : topic.name
        }
      >
        {topic.displayTitle || topic.name}
      </div>

      {topic.displaySummary ? (
        <p
          className="topic-card-summary"
          title={
            topic.summarySource === "ai" && topic.summaryModel
              ? `${topic.displaySummary}\n（AI 总结 · ${topic.summaryModel}）`
              : topic.displaySummary
          }
          data-topic-summary
        >
          {topic.displaySummary}
        </p>
      ) : null}

      <div className="topic-card-meta">
        {topic.displayTitle ? (
          <span className="meta-chip is-topic-id font-mono" title={topic.name}>
            {truncateMiddle(topic.name, 22)}
          </span>
        ) : null}
        <span
          className="meta-chip max-w-[220px]"
          title={
            topic.model
              ? `${topic.agent || "?"} · ${topic.model}`
              : topic.agent || "agent 未记录"
          }
        >
          <Bot className="h-3 w-3 shrink-0" />
          <span className="min-w-0 truncate">
            {topic.model
              ? `${topic.agent || "?"} · ${shortModelName(topic.model)}`
              : topic.agent || "agent?"}
          </span>
        </span>
        <span
          className="meta-chip"
          title={topic.repoName || topic.cwd || "repo 未记录"}
        >
          <FolderGit2 className="h-3 w-3" />
          {topic.repoName || "repo?"}
        </span>
        {topic.parent && (
          <span className="meta-chip is-parent" title={`父话题 ${topic.parent}`}>
            <GitBranch className="h-3 w-3" />
            {truncateMiddle(topic.parent, 22)}
          </span>
        )}
        {!topic.parent && hostLabel && (
          <span
            className="meta-chip is-host-origin font-mono"
            data-topic-host={hostLabel}
            title={`主会话来源：${hostLabel}`}
          >
            <Waypoints className="h-3 w-3" />
            {hostLabel}
          </span>
        )}
      </div>

      {eventText && (
        <div className="latest-event" title={eventText}>
          <Radio className="h-3 w-3 shrink-0 text-[var(--green)]" />
          <span>{eventText}</span>
        </div>
      )}

      {hasFamilyChildren && family && (
        <div
          className="topic-children-box"
          onClick={(event) => event.stopPropagation()}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <button
            type="button"
            className="topic-children-toggle"
            data-children-toggle={topic.name}
            aria-expanded={childrenExpanded}
            onClick={(event) => {
              event.stopPropagation();
              setFamilyExpanded(topic.name, !childrenExpanded);
            }}
          >
            {childrenExpanded ? (
              <ChevronDown className="h-3 w-3 shrink-0" />
            ) : (
              <ChevronRight className="h-3 w-3 shrink-0" />
            )}
            <GitBranch className="h-3 w-3 shrink-0 text-[var(--blue)]" />
            <span className="topic-children-label">
              {childSummaryLine(family)}
            </span>
          </button>

          {childrenExpanded && (
            <div className="topic-children-list" data-children-list={topic.name}>
              {visibleChildren.map((child) => {
                const childEvent = latestEvents?.[child.name];
                const childEventText = childEvent
                  ? childEvent.title || childEvent.detail || childEvent.kind
                  : null;
                const childTitle =
                  child.displayTitle || shortChildLabel(child.name, topic.name);
                const isChildSelected = selectedTopic === child.name;
                const isFilterMatch = Boolean(
                  matchedDescendants?.has(child.name),
                );
                const childTone = topicStatusTone(child);
                return (
                  <button
                    key={child.name}
                    type="button"
                    className={cn(
                      "topic-child-row",
                      isChildSelected && "is-selected",
                      isFilterMatch && "is-filter-match",
                    )}
                    data-child-row={child.name}
                    title={[
                      child.displayTitle
                        ? `${child.displayTitle} (${child.name})`
                        : child.name,
                      child.displaySummary,
                      childEventText ? `实时: ${childEventText}` : null,
                    ]
                      .filter(Boolean)
                      .join("\n")}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (onSelectChild) {
                        onSelectChild(
                          topic.name,
                          child.name,
                          family.paths?.[child.name] || [topic.name, child.name],
                        );
                      } else {
                        onSelect(child.name);
                      }
                    }}
                  >
                    <span
                      className={cn(
                        "topic-child-dot",
                        `tone-${childTone}`,
                        child.status === "running" && "is-pulsing",
                      )}
                      aria-hidden="true"
                    />
                    <span className="topic-child-title">{childTitle}</span>
                    <span
                      className={cn(
                        "topic-child-meta font-mono tabular",
                        `tone-${childTone}`,
                      )}
                    >
                      {childMetricLabel(child)}
                    </span>
                  </button>
                );
              })}
              {hiddenChildrenCount > 0 && (
                <button
                  type="button"
                  className="topic-children-more"
                  onClick={(event) => {
                    event.stopPropagation();
                    setFamilyShowAll(topic.name, true);
                  }}
                >
                  展开其余 {hiddenChildrenCount} 个子 Agent
                </button>
              )}
            </div>
          )}
        </div>
      )}

      <div className="topic-card-foot">
        <span className="foot-chip">
          <Clock3 className="h-3 w-3" />
          {timeLabel(topic, family)}
        </span>
        {liveProcCount > 0 ? (
          <span className="foot-chip">
            <Cpu className="h-3 w-3" />
            {liveProcCount} proc
          </span>
        ) : null}
        {!hasFamilyChildren && topic.branches.length > 0 && (
          <span className="foot-chip">
            <GitBranch className="h-3 w-3" />
            {topic.branches.length}
          </span>
        )}
        {familyUsage &&
        (familyUsage.totalTokens > 0 || familyUsage.costUsd > 0) ? (
          <span
            className="foot-chip"
            data-topic-usage
            title={
              hasFamilyChildren
                ? `家族汇总（主任务 + ${allChildren.length} 个子 Agent）· tokens ${familyUsage.totalTokens} · cost $${familyUsage.costUsd.toFixed(4)} · cache ${familyUsage.cacheReadTokens}↓/${familyUsage.cacheWriteTokens}↑`
                : `tokens ${familyUsage.totalTokens} · cost $${familyUsage.costUsd.toFixed(4)} · cache ${familyUsage.cacheReadTokens}↓/${familyUsage.cacheWriteTokens}↑`
            }
          >
            <Coins className="h-3 w-3" />
            {formatTokens(familyUsage.totalTokens)} ·{" "}
            {formatCostUsd(familyUsage.costUsd)}
          </span>
        ) : null}
        {topic.quotaFallbackCount > 0 && (
          <Badge tone="amber" mono>
            ↓{topic.quotaFallbackCount}
          </Badge>
        )}
      </div>
    </article>
  );
}, topicCardPropsEqual);

function topicCardPropsEqual(prev: TopicCardProps, next: TopicCardProps) {
  if (prev === next) return true;
  const prevKeys = Object.keys(prev) as Array<keyof TopicCardProps>;
  const nextKeys = Object.keys(next) as Array<keyof TopicCardProps>;
  if (prevKeys.length !== nextKeys.length) return false;
  for (const key of prevKeys) {
    if (key === "topic") continue;
    if (!Object.is(prev[key], next[key])) return false;
  }
  const prevTopic = prev.topic;
  const nextTopic = next.topic;
  if (Object.is(prevTopic, nextTopic)) return true;
  const prevTopicKeys = Object.keys(prevTopic) as Array<keyof TopicSummary>;
  const nextTopicKeys = Object.keys(nextTopic) as Array<keyof TopicSummary>;
  if (prevTopicKeys.length !== nextTopicKeys.length) return false;
  // 浅比较含 model 在内的全部话题字段，模型从 null 变为真实值时必须重绘
  return prevTopicKeys.every((key) => Object.is(prevTopic[key], nextTopic[key]));
}

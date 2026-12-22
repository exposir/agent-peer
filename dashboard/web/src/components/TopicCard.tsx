import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { memo, type KeyboardEventHandler, type PointerEventHandler } from "react";
import {
  Bot,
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
} from "lucide-react";

import type { BoardColumnId } from "../lib/board";
import {
  formatDuration,
  formatRelativeTime,
  statusLabel,
  statusTone,
  truncateMiddle,
} from "../lib/format";
import { formatCostUsd, formatTokens } from "../lib/orchestration";
import { cn } from "../lib/utils";
import type { RawEvent, TopicSummary } from "../types";
import { Badge, IconButton } from "./ui/primitives";

export interface TopicCardProps {
  topic: TopicSummary;
  columnId: BoardColumnId;
  latestEvent?: RawEvent | null;
  selected: boolean;
  pinned: boolean;
  onSelect: (name: string) => void;
  onTogglePin: (name: string) => void;
  onRequestClose: (topic: TopicSummary) => void;
}

function timeLabel(topic: TopicSummary) {
  if (topic.status === "deadlock") {
    return `锁 ${formatDuration(topic.deadlock?.lockAgeSec)}`;
  }
  if (topic.status === "stalled") {
    return `日志 ${formatDuration(topic.running?.lastLogAgeSec)} 未动`;
  }
  if (topic.status === "running") {
    return formatDuration(topic.running?.elapsedSec);
  }
  return formatRelativeTime(topic.updatedAt);
}

export const TopicCard = memo(function TopicCard({
  topic,
  columnId,
  latestEvent,
  selected,
  pinned,
  onSelect,
  onTogglePin,
  onRequestClose,
}: TopicCardProps) {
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
      status: topic.status,
      columnId,
    },
  });
  const pointerDown = listeners?.onPointerDown as
    | PointerEventHandler<HTMLElement>
    | undefined;
  const keyboardDown = listeners?.onKeyDown as
    | KeyboardEventHandler<HTMLButtonElement>
    | undefined;
  const eventText = latestEvent
    ? latestEvent.title || latestEvent.detail || latestEvent.kind
    : null;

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
        topic.status === "deadlock" && "tone-deadlock",
        topic.status === "stalled" && "tone-stalled",
      )}
      data-topic-card={topic.name}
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
        <div className="flex items-center gap-1.5">
          {topic.status === "running" && <span className="running-pulse" />}
          <Badge tone={statusTone(topic.status)} mono>
            {(topic.status === "deadlock" || topic.status === "stalled") && (
              <TriangleAlert className="h-2.5 w-2.5" />
            )}
            {statusLabel(topic.status)}
          </Badge>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {(topic.status === "deadlock" ||
            topic.status === "stalled" ||
            topic.status === "running") && (
            <IconButton
              label={
                topic.status === "deadlock"
                  ? `解除死锁 ${topic.name}`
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
        <span className="meta-chip" title={topic.agent || "agent 未记录"}>
          <Bot className="h-3 w-3" />
          {topic.agent || "agent?"}
        </span>
        <span className="meta-chip" title={topic.repoName || topic.cwd || "repo 未记录"}>
          <FolderGit2 className="h-3 w-3" />
          {topic.repoName || "repo?"}
        </span>
        {topic.parent && (
          <span className="meta-chip is-parent" title={`父话题 ${topic.parent}`}>
            <GitBranch className="h-3 w-3" />
            {truncateMiddle(topic.parent, 22)}
          </span>
        )}
      </div>

      {eventText && (
        <div className="latest-event" title={eventText}>
          <Radio className="h-3 w-3 shrink-0 text-[var(--green)]" />
          <span>{eventText}</span>
        </div>
      )}

      <div className="topic-card-foot">
        <span className="foot-chip">
          <Clock3 className="h-3 w-3" />
          {timeLabel(topic)}
        </span>
        {topic.running?.children.length ? (
          <span className="foot-chip">
            <Cpu className="h-3 w-3" />
            {topic.running.children.length} proc
          </span>
        ) : null}
        {topic.branches.length > 0 && (
          <span className="foot-chip">
            <GitBranch className="h-3 w-3" />
            {topic.branches.length}
          </span>
        )}
        {topic.usage &&
        (topic.usage.totalTokens > 0 || topic.usage.costUsd > 0) ? (
          <span
            className="foot-chip"
            data-topic-usage
            title={`tokens ${topic.usage.totalTokens} · cost $${topic.usage.costUsd.toFixed(4)} · cache ${topic.usage.cacheReadTokens}↓/${topic.usage.cacheWriteTokens}↑`}
          >
            <Coins className="h-3 w-3" />
            {formatTokens(topic.usage.totalTokens)} ·{" "}
            {formatCostUsd(topic.usage.costUsd)}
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
});

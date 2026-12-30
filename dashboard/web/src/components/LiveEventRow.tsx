// [INPUT]: 依赖 lucide-react、../lib/format 的 eventCategory、../lib/inspector-fold 的 eventDetailMetrics 与 ../types 的 RawEvent
// [OUTPUT]: 导出 LiveEventRow 单条实时日志事件行（含长事件折叠开关与类别图标）
// [POS]: dashboard/web/src/components 的 Live 日志行单元，被 InspectorLiveTab 渲染于渐进日志流中
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import {
  AlertCircle,
  Brain,
  MessageSquare,
  Terminal,
  Wrench,
} from "lucide-react";

import { eventCategory } from "../lib/format";
import { eventDetailMetrics } from "../lib/inspector-fold";
import { cn } from "../lib/utils";
import type { RawEvent } from "../types";

const EVENT_ICONS = {
  thinking: Brain,
  tool: Wrench,
  text: MessageSquare,
  error: AlertCircle,
  other: Terminal,
};

export function LiveEventRow({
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
      <span className="log-event-kind" title={event.kind || "event"}>
        <Icon className="h-3 w-3 shrink-0" />
        <span className="min-w-0 truncate">{event.kind || "event"}</span>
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

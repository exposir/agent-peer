// [INPUT]: 依赖 lucide-react、../lib/api 摘要触发、../lib/format（含 shortModelName）、../lib/orchestration、../store/use-dashboard-store 置顶状态、../store/use-toast-store 通知与 ./ui/primitives
// [OUTPUT]: 导出 InspectorHeader 顶栏组件，承载面包屑、标题摘要、状态徽章、摘要/置顶/停轮/清锁动作、含 agent/model 元信息网格与用量条
// [POS]: dashboard/web/src/components 的详情抽屉头部独立视图，由 Inspector 注入话题、宿主归属、家族进度与关闭回调
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { useState, type ReactNode } from "react";
import {
  Coins,
  GitBranch,
  LockKeyholeOpen,
  Maximize2,
  Minimize2,
  Pin,
  PinOff,
  Sparkles,
  Square,
  X,
} from "lucide-react";

import { ensureTopicSummaries } from "../lib/api";
import {
  displayValue,
  formatRelativeTime,
  shortModelName,
  statusLabel,
  statusTone,
  topicStatusLabel,
  topicStatusTone,
} from "../lib/format";
import type { HostCoordinatorSpec } from "../lib/host-scope";
import type { FamilyLiveProgress } from "../lib/live-progress";
import { formatCostUsd, formatTokens } from "../lib/orchestration";
import { cn, errorMessage } from "../lib/utils";
import { useDashboardStore } from "../store/use-dashboard-store";
import { useToastStore } from "../store/use-toast-store";
import type { TopicSummary } from "../types";
import { PEER_STATE_META } from "./InspectorTabs";
import { Badge, Button, IconButton, MicroLabel } from "./ui/primitives";

export function InspectorHeader({
  topic,
  routeNav,
  hostInfo,
  familyProgress,
  wide,
  onToggleWide,
  closeLabel,
  onRequestClose,
  onCollapse,
}: {
  topic: TopicSummary;
  routeNav?: ReactNode;
  hostInfo: HostCoordinatorSpec | null;
  familyProgress: FamilyLiveProgress | null;
  wide: boolean;
  onToggleWide?: () => void;
  closeLabel: string;
  onRequestClose: (topic: TopicSummary) => void;
  onCollapse: () => void;
}) {
  const notify = useToastStore((state) => state.notify);
  const pinnedTopicNames = useDashboardStore((state) => state.pinnedTopicNames);
  const togglePinnedTopic = useDashboardStore((state) => state.togglePinnedTopic);
  const [summarizing, setSummarizing] = useState(false);
  const isPinned = pinnedTopicNames.includes(topic.name);
  const active = topic.status === "running" || topic.status === "stalled";
  const deadlocked = topic.status === "deadlock";
  const effectiveFamilyStatus =
    familyProgress?.hasActiveDescendants && topic.status === "idle"
      ? familyProgress.effectiveStatus
      : null;
  const badgeTone =
    effectiveFamilyStatus !== null
      ? statusTone(effectiveFamilyStatus)
      : topicStatusTone(topic);
  const badgeLabel =
    effectiveFamilyStatus !== null
      ? statusLabel(effectiveFamilyStatus)
      : topicStatusLabel(topic);

  async function triggerAiResummary() {
    if (summarizing) return;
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

  return (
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
              <Badge tone={badgeTone} mono>
                {badgeLabel}
              </Badge>
              {familyProgress && familyProgress.counts.running > 0 ? (
                <Badge tone="green" mono data-inspector-active-children>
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
                  className="max-w-full overflow-hidden"
                  title={topic.worktreePath || topic.worktreeBranch}
                >
                  <GitBranch className="h-3 w-3 shrink-0" />
                  <span className="min-w-0 truncate">
                    worktree {topic.worktreeBranch}
                  </span>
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
              onClick={() => onRequestClose(topic)}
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
              onClick={() => onRequestClose(topic)}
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
        <span
          data-inspector-model={topic.model || ""}
          title={topic.model || undefined}
        >
          <MicroLabel>model</MicroLabel>
          <span className="min-w-0 truncate">
            {topic.model ? shortModelName(topic.model) : "—"}
          </span>
        </span>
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
  );
}

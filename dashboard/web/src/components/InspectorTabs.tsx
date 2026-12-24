// [INPUT]: 依赖 @dnd-kit/sortable、../lib/inspector-fold 轮次折叠计算器、../lib/format 与 ./ui/primitives
// [OUTPUT]: 导出 SortableInspectorTab、PEER_STATE_META/TASK_STATUS_TONE、TranscriptTab、PlanTab、BoardSection 与 BranchesTab
// [POS]: dashboard/web/src/components 的详情抽屉静态标签面板与可排序标签栏组件层，供 Inspector 与 InspectorLiveTab 复用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { useEffect, useMemo, useRef, useState } from "react";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  ExternalLink,
  GitBranch,
  Terminal,
} from "lucide-react";

import {
  formatDateTime,
  topicStatusLabel,
  topicStatusTone,
} from "../lib/format";
import {
  defaultTurnExpansion,
  reconcileTurnExpansion,
  summarizeTurn,
  textMetrics,
  turnExpansionKey,
} from "../lib/inspector-fold";
import type { InspectorTab } from "../lib/inspector";
import { cn } from "../lib/utils";
import type {
  BoardEntry,
  BoardTask,
  PeerState,
  Plan,
  TopicSummary,
  Turn,
} from "../types";
import { Badge, Button, IconButton, MicroLabel, type BadgeTone } from "./ui/primitives";

export const TAB_LABEL_MAP: Record<InspectorTab, string> = {
  live: "Live",
  flow: "编排",
  transcript: "Transcript",
  plan: "Plan",
  branches: "Branches",
};

export function SortableInspectorTab({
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

export const PEER_STATE_META: Record<PeerState, { label: string; tone: BadgeTone }> = {
  waiting: { label: "等待中", tone: "neutral" },
  needs_you: { label: "需要你", tone: "amber" },
  verified: { label: "已验证", tone: "green" },
  merged: { label: "已合并", tone: "green" },
  closed: { label: "已关闭", tone: "neutral" },
};

export const TASK_STATUS_TONE: Record<string, BadgeTone> = {
  open: "neutral",
  claimed: "amber",
  proved: "green",
  refuted: "red",
  split: "neutral",
};

export function BoardSection({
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


export function TranscriptTab({ turns }: { turns: Turn[] }) {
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

export function PlanTab({ plan }: { plan: Plan }) {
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

export function BranchesTab({
  topic,
  branches,
  onDrill,
}: {
  topic: TopicSummary;
  branches: TopicSummary[];
  onDrill: (name: string) => void;
}) {
  return (
    <div className="space-y-3">
      <section className="inspector-subsection">
        <div className="subsection-head">
          <MicroLabel>lineage</MicroLabel>
        </div>
        <div className="lineage-row">
          <span>parent</span>
          {topic.parent ? (
            <button type="button" onClick={() => onDrill(topic.parent!)}>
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
                onClick={() => onDrill(branch.name)}
              >
                <GitBranch className="h-3.5 w-3.5" />
                <span className="min-w-0 flex-1 truncate">{branch.name}</span>
                <Badge tone={topicStatusTone(branch)} mono>
                  {topicStatusLabel(branch)}
                </Badge>
              </button>
            ))
          ) : (
            <span className="text-[11px] text-[var(--subtle-foreground)]">
              无子分支
            </span>
          )}
        </div>
      </section>
    </div>
  );
}

import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowUpRight,
  Bot,
  Brain,
  ChevronLeft,
  Clock3,
  Copy,
  Cpu,
  ExternalLink,
  GitBranch,
  LoaderCircle,
  MessageSquare,
  Pin,
  PinOff,
  Play,
  Radio,
  RotateCcw,
  Square,
  Terminal,
  TriangleAlert,
  Wrench,
  X,
} from "lucide-react";

import { useLogStream } from "../hooks/use-log-stream";
import { useTopicDetail } from "../hooks/use-topic-detail";
import { killChild, stopRound } from "../lib/api";
import {
  displayValue,
  eventCategory,
  formatBytes,
  formatDateTime,
  formatDuration,
  formatRelativeTime,
  statusLabel,
  statusTone,
} from "../lib/format";
import { defaultInspectorTab } from "../lib/inspector";
import { cn, errorMessage } from "../lib/utils";
import { useDashboardStore } from "../store/use-dashboard-store";
import { useToastStore } from "../store/use-toast-store";
import type { RawEvent, TopicSummary } from "../types";
import { ConfirmDialog } from "./ui/dialogs";
import { Badge, Button, EmptyState, IconButton, MicroLabel } from "./ui/primitives";

type InspectorTab = "live" | "transcript" | "plan" | "branches";
type PendingOperation =
  | { type: "stop" }
  | { type: "kill"; pid: number; command: string };

const TAB_LABELS: Array<{ id: InspectorTab; label: string }> = [
  { id: "live", label: "Live" },
  { id: "transcript", label: "Transcript" },
  { id: "plan", label: "Plan" },
  { id: "branches", label: "Branches" },
];

const EVENT_ICONS = {
  thinking: Brain,
  tool: Wrench,
  text: MessageSquare,
  error: AlertCircle,
  other: Terminal,
};

function EventRow({ event }: { event: RawEvent }) {
  const category = eventCategory(event.kind);
  const Icon = EVENT_ICONS[category];
  return (
    <div className={cn("log-event", `is-${category}`)}>
      <span className="log-event-kind">
        <Icon className="h-3 w-3" />
        {event.kind || "event"}
      </span>
      <div className="min-w-0 flex-1">
        {event.title && <div className="log-event-title">{event.title}</div>}
        {event.detail && <div className="log-event-detail">{event.detail}</div>}
      </div>
      <span className="log-event-seq font-mono tabular">{event.seq ?? "·"}</span>
    </div>
  );
}

function LiveTab({
  topic,
  rounds,
  onRequestKill,
}: {
  topic: TopicSummary;
  rounds: { logFile: string; round: number; mtime: string | null; logBytes: number }[];
  onRequestKill: (pid: number, command: string) => void;
}) {
  const initialFile = rounds.at(-1)?.logFile || null;
  const [file, setFile] = useState(initialFile);
  const [autoScroll, setAutoScroll] = useState(true);
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  const previousTopic = useRef(topic.name);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const { log, status, error } = useLogStream(topic.name, file, true);

  useEffect(() => {
    const topicChanged = previousTopic.current !== topic.name;
    previousTopic.current = topic.name;
    const availableFiles = rounds.map((round) => round.logFile);
    const latestFile = availableFiles.at(-1) || null;
    if (topicChanged || !file || !availableFiles.includes(file)) {
      setFile(latestFile);
    }
  }, [file, rounds, topic.name]);

  useEffect(() => {
    if (!autoScroll || !scrollRef.current) return;
    scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [autoScroll, log.events.length]);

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

  if (!rounds.length) {
    return (
      <EmptyState
        title="没有可读取的轮次日志"
        description="该话题还没有 raw/00N-agent.log 文件。"
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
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

      <div className="live-toolbar">
        <div className="flex min-w-0 items-center gap-2">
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
        <div className="flex items-center gap-1.5">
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
          log.events.map((event, index) => (
            <EventRow key={`${event.seq ?? "event"}-${index}`} event={event} />
          ))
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
  );
}

export function Inspector({
  topics,
  selectedTopic,
  onSelect,
  onRefresh,
  onCollapse,
}: {
  topics: TopicSummary[];
  selectedTopic: string | null;
  onSelect: (name: string) => void;
  onRefresh: () => void;
  onCollapse: () => void;
}) {
  const [tab, setTab] = useState<InspectorTab>("live");
  const activeTopic = useRef<string | null>(null);
  const manualTab = useRef(false);
  const [pending, setPending] = useState<PendingOperation | null>(null);
  const [busy, setBusy] = useState(false);
  const notify = useToastStore((state) => state.notify);
  const pinnedTopicNames = useDashboardStore((state) => state.pinnedTopicNames);
  const togglePinnedTopic = useDashboardStore((state) => state.togglePinnedTopic);
  const { detail, loading, error, reload } = useTopicDetail(selectedTopic);
  const summary = topics.find((topic) => topic.name === selectedTopic) || null;
  const topic = detail?.topic
    ? { ...detail.topic, ...(summary || {}) }
    : summary;
  const branches = useMemo(() => {
    if (!topic) return [];
    const names = new Set(topic.branches);
    return topics.filter(
      (item) => item.parent === topic.name || names.has(item.name),
    );
  }, [topic, topics]);

  useEffect(() => {
    if (!topic) {
      activeTopic.current = null;
      manualTab.current = false;
      return;
    }
    if (activeTopic.current !== topic.name) {
      activeTopic.current = topic.name;
      manualTab.current = false;
      setTab(defaultInspectorTab(topic, detail));
      return;
    }
    if (!manualTab.current) {
      setTab(defaultInspectorTab(topic, detail));
    }
  }, [detail, topic?.hasPlan, topic?.name, topic?.status]);

  async function executeOperation() {
    if (!pending || !topic || busy) return;
    setBusy(true);
    try {
      if (pending.type === "stop") {
        const result = await stopRound(topic.name);
        notify(result.message || "已发送停止信号", "success");
      } else {
        const result = await killChild(topic.name, pending.pid);
        notify(result.message || `已终止 PID ${pending.pid}`, "success");
      }
      setPending(null);
      reload();
      onRefresh();
    } catch (operationError) {
      notify(errorMessage(operationError), "error");
    } finally {
      setBusy(false);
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
  const openOperation =
    pending?.type === "stop"
      ? {
          title: "停止当前轮次",
          description: `将向 ${topic.name} 的 peer.sh 进程发送 SIGTERM。`,
          detail: `topic=${topic.name}\npid=${topic.running?.pid ?? "—"}`,
          label: "确认停止",
        }
      : pending?.type === "kill"
        ? {
            title: "终止子进程",
            description: `将向 PID ${pending.pid} 发送 SIGTERM。`,
            detail: pending.command,
            label: "确认终止",
          }
        : null;

  return (
    <aside className="inspector">
      <header className="inspector-header">
        <div className="inspector-kicker">
          <span className="text-[var(--muted-foreground)]">peer://topics</span>
          <span>/</span>
          <span className="truncate">{topic.name}</span>
        </div>
        <div className="inspector-title-row">
          <div className="min-w-0">
            <h1 className="inspector-title" title={topic.name}>
              {topic.name}
            </h1>
            <div className="inspector-badges">
              <Badge tone={statusTone(topic.status)} mono>
                {statusLabel(topic.status)}
              </Badge>
              {topic.metaMissing && <Badge tone="amber">meta 缺失</Badge>}
              {topic.quotaFallbackCount > 0 && (
                <Badge tone="amber" mono>
                  ↓ quota {topic.quotaFallbackCount}
                </Badge>
              )}
            </div>
          </div>
          <div className="inspector-actions">
            <IconButton
              label={isPinned ? "取消置顶" : "置顶关注"}
              active={isPinned}
              onClick={() => togglePinnedTopic(topic.name)}
            >
              {isPinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
            </IconButton>
            {topic.parent && (
              <IconButton
                label={`跳转父话题 ${topic.parent}`}
                onClick={() => onSelect(topic.parent!)}
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </IconButton>
            )}
            {active && (
              <Button
                variant="danger"
                size="xs"
                onClick={() => setPending({ type: "stop" })}
              >
                <Square className="h-3 w-3" />
                停轮
              </Button>
            )}
            <IconButton label="收起检视器" onClick={onCollapse}>
              <X className="h-3.5 w-3.5" />
            </IconButton>
          </div>
        </div>

        <div className="inspector-meta-grid">
          <span><MicroLabel>agent</MicroLabel>{displayValue(topic.agent, "—")}</span>
          <span><MicroLabel>repo</MicroLabel>{displayValue(topic.repoName, "—")}</span>
          <span><MicroLabel>session</MicroLabel>{displayValue(topic.session, "—")}</span>
          <span><MicroLabel>updated</MicroLabel>{formatRelativeTime(topic.updatedAt)}</span>
          <span className="inspector-meta-wide"><MicroLabel>cwd</MicroLabel>{displayValue(topic.cwd, "—")}</span>
        </div>
      </header>

      <nav
        className="inspector-tabs"
        aria-label="Inspector tabs"
        role="tablist"
      >
        {TAB_LABELS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            className={cn("inspector-tab", tab === item.id && "is-active")}
            onClick={() => {
              manualTab.current = true;
              setTab(item.id);
            }}
          >
            {item.label}
            {item.id === "live" && detail?.rounds.length ? (
              <span className="tab-count font-mono tabular">{detail.rounds.length}</span>
            ) : null}
            {item.id === "transcript" && detail?.turns.length ? (
              <span className="tab-count font-mono tabular">{detail.turns.length}</span>
            ) : null}
            {item.id === "branches" && branches.length ? (
              <span className="tab-count font-mono tabular">{branches.length}</span>
            ) : null}
          </button>
        ))}
      </nav>

      <div className="inspector-body scroll-stable">
        {loading && !detail ? (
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
            topic={topic}
            rounds={detail?.rounds || []}
            onRequestKill={(pid, command) => setPending({ type: "kill", pid, command })}
          />
        ) : tab === "transcript" ? (
          detail?.turns.length ? (
            <div className="turns-list">
              {detail.turns.map((turn) => (
                <article key={turn.index} className="turn-card">
                  <header>
                    <span className="turn-index font-mono tabular">#{turn.index}</span>
                    <span>{turn.who}</span>
                    <span className="ml-auto">{turn.timestamp}</span>
                  </header>
                  <p>{turn.body}</p>
                </article>
              ))}
            </div>
          ) : (
            <EmptyState title="暂无 transcript" description="查询 transcript.md 后仍未发现轮次。" />
          )
        ) : tab === "plan" ? (
          detail?.plan?.nodes.length || detail?.plan?.raw ? (
            <div className="space-y-3">
              {detail.plan.nodes.length > 0 && (
                <div className="plan-table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Node</th><th>Task</th><th>Agent</th><th>Deps</th><th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detail.plan.nodes.map((node) => (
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
              {detail.plan.decisions.length > 0 && (
                <section className="inspector-subsection">
                  <div className="subsection-head"><MicroLabel>decisions</MicroLabel></div>
                  {detail.plan.decisions.map((decision, index) => (
                    <div key={`${decision}-${index}`} className="decision-row">{decision}</div>
                  ))}
                </section>
              )}
              {detail.plan.raw && (
                <pre className="terminal-output whitespace-pre-wrap rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--code-bg)] px-3 py-3 font-mono text-[11px] leading-5 text-[var(--code-fg)]">
                  {detail.plan.raw}
                </pre>
              )}
            </div>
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
                  <button type="button" onClick={() => onSelect(topic.parent!)}>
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
                      onClick={() => onSelect(branch.name)}
                    >
                      <GitBranch className="h-3.5 w-3.5" />
                      <span className="min-w-0 flex-1 truncate">{branch.name}</span>
                      <Badge tone={statusTone(branch.status)} mono>
                        {statusLabel(branch.status)}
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
    </aside>
  );
}

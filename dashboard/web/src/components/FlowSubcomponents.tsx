// [INPUT]: 依赖 lucide-react、../lib/flow-topology 拓扑模型、../lib/format、../lib/orchestration 与 ./ui/primitives
// [OUTPUT]: 导出 FlowNodeCard 拓扑节点卡（优先展示节点 effectiveStatus 家族状态）、StageStepper 阶段步进条、TaskTreeRows 任务树与 BoardPostCard 消息卡
// [POS]: dashboard/web/src/components 的编排流原子展示组件集，由 FlowView 与 FlowTimelineBoard 组合渲染
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import {
  Bot,
  Clock3,
  Coins,
  GitBranch,
  GitMerge,
  MessageSquare,
  Terminal,
} from "lucide-react";

import {
  STAGE_LABELS,
  STAGE_ORDER,
  TASK_STATUS_TONE,
  postKindTone,
  type GraphBox,
} from "../lib/flow-topology";
import {
  formatDuration,
  statusLabel,
  statusTone,
  truncateMiddle,
} from "../lib/format";
import {
  formatCostUsd,
  formatTokens,
  isStragglerNode,
  type TaskTreeNode,
} from "../lib/orchestration";
import { cn } from "../lib/utils";
import type {
  BoardEntry,
  OrchestrationNode,
  OrchestrationStage,
  OrchestrationStageStatus,
} from "../types";
import { Badge } from "./ui/primitives";

export function FlowNodeCard({
  node,
  displayTitle,
  displaySummary,
  box,
  selected,
  hovered,
  straggler,
  onSelect,
  onHover,
}: {
  node: OrchestrationNode;
  displayTitle?: string | null;
  displaySummary?: string | null;
  box: GraphBox;
  selected: boolean;
  hovered: boolean;
  straggler: boolean;
  onSelect: (name: string) => void;
  onHover: (name: string | null) => void;
}) {
  const usage = node.usage;
  const hasUsage = Boolean(
    usage && ((usage.totalTokens || 0) > 0 || (usage.costUsd || 0) > 0),
  );
  const durationMs =
    node.durationMs ||
    (node.runningElapsedSec !== null && node.runningElapsedSec !== undefined
      ? node.runningElapsedSec * 1000
      : 0);
  const displayStatus = node.effectiveStatus ?? node.status;
  const merged = Boolean(node.mergedAt) || displayStatus === "merged";
  const rawSlug = node.label || node.name;
  const primaryLabel = displayTitle || rawSlug;
  const title = [
    displayTitle || null,
    node.name,
    displaySummary || node.goal || node.task || node.summary || "",
  ]
    .filter(Boolean)
    .join("\n");

  return (
    <button
      type="button"
      className={cn(
        "flow-node",
        node.role === "root" && "is-root",
        selected && "is-selected",
        hovered && "is-hovered",
        straggler && "is-straggler",
        `tone-${statusTone(displayStatus)}`,
      )}
      style={{
        left: `${box.x / 10}%`,
        width: `${box.w / 10}%`,
        top: `${box.y}px`,
        height: `${box.h}px`,
      }}
      data-flow-node={node.name}
      data-node-role={node.role}
      data-straggler={straggler ? "true" : "false"}
      data-running={node.isRunning || displayStatus === "running" ? "true" : "false"}
      aria-pressed={selected}
      aria-label={`编排节点 ${node.name}`}
      title={title}
      onClick={() => onSelect(node.name)}
      onMouseEnter={() => onHover(node.name)}
      onMouseLeave={() => onHover(null)}
      onFocus={() => onHover(node.name)}
      onBlur={() => onHover(null)}
    >
      <span className="flow-node-row flow-node-head">
        <span
          className={cn(
            "flow-node-name",
            displayTitle ? "is-human-title" : "font-mono",
          )}
        >
          {primaryLabel}
        </span>
        <span className="flow-node-agent">
          <Bot className="h-2.5 w-2.5 shrink-0" />
          <span className="min-w-0 truncate">{node.agent || "agent?"}</span>
        </span>
      </span>
      {displayTitle ? (
        <span className="flow-node-row flow-node-sub font-mono">
          {rawSlug}
        </span>
      ) : null}
      <span className="flow-node-row flow-node-status">
        <span className="flow-node-status-main">
          {node.isRunning || displayStatus === "running" ? (
            <span className="running-pulse" />
          ) : (
            <span className={cn("flow-status-dot", `tone-${statusTone(displayStatus)}`)} />
          )}
          <Badge tone={statusTone(displayStatus)} mono>
            {statusLabel(displayStatus)}
          </Badge>
          {node.peerState && box.w > 220 ? (
            <span className="flow-node-peer font-mono">{node.peerState}</span>
          ) : null}
        </span>
        {straggler ? (
          <span className="flow-straggler-tag" data-straggler-tag>
            慢节点
          </span>
        ) : null}
      </span>
      <span className="flow-node-row flow-node-timing font-mono tabular">
        <Clock3 className="h-2.5 w-2.5" />
        <span>{formatDuration(durationMs / 1000)}</span>
        <span className="flow-node-divider">·</span>
        <span>{node.turns} 轮</span>
        {node.quotaFallbackCount > 0 ? (
          <span className="flow-node-fallback">↓{node.quotaFallbackCount}</span>
        ) : null}
      </span>
      <span className="flow-node-row flow-node-foot">
        {hasUsage && usage ? (
          <span className="flow-node-usage font-mono tabular">
            <Coins className="h-2.5 w-2.5" />
            {formatTokens(usage.totalTokens)} · {formatCostUsd(usage.costUsd)}
          </span>
        ) : null}
        {merged ? (
          <span className="flow-node-tag is-merged">
            <GitMerge className="h-2.5 w-2.5" />
            merged
          </span>
        ) : node.worktreeBranch ? (
          <span
            className="flow-node-tag is-worktree font-mono"
            title={node.worktreeBranch}
          >
            <GitBranch className="h-2.5 w-2.5" />
            {truncateMiddle(node.worktreeBranch, 16)}
          </span>
        ) : null}
        {!hasUsage && !merged && !node.worktreeBranch ? (
          <span className="flow-node-usage is-muted font-mono tabular">
            {node.postCount > 0 ? `${node.postCount} posts` : "—"}
          </span>
        ) : null}
      </span>
    </button>
  );
}

export function TaskTreeRows({
  nodes,
  expandedTasks,
  onToggleTask,
  resolveOwner,
  onSelect,
  activeTopic,
}: {
  nodes: TaskTreeNode[];
  expandedTasks: Set<number>;
  onToggleTask: (id: number) => void;
  resolveOwner: (owner: string | null | undefined) => string | null;
  onSelect: (name: string) => void;
  activeTopic: string | null;
}) {
  return (
    <>
      {nodes.map((treeNode) => {
        const task = treeNode.task;
        const expanded = expandedTasks.has(task.id);
        const ownerTarget = resolveOwner(task.owner);
        const active = Boolean(
          activeTopic &&
            (task.owner === activeTopic || ownerTarget === activeTopic),
        );
        return (
          <div key={task.id} className="flow-task-branch">
            <div
              className={cn("flow-task-row", active && "is-active")}
              style={{ paddingLeft: `${8 + Math.min(treeNode.depth, 2) * 16}px` }}
              data-flow-task={task.id}
              data-task-depth={Math.min(treeNode.depth, 2)}
            >
              <div className="flow-task-main">
                <span className="flow-task-id font-mono tabular">
                  T#{task.id}
                </span>
                <Badge tone={TASK_STATUS_TONE[task.status] || "neutral"} mono>
                  {task.status}
                </Badge>
                {task.dependsOn && task.dependsOn.length > 0 ? (
                  <Badge
                    tone="blue"
                    mono
                    data-flow-task-deps={task.dependsOn.join(",")}
                    title={`依赖前置任务：${task.dependsOn.map((id) => `T#${id}`).join(", ")}`}
                  >
                    after {task.dependsOn.map((id) => `#${id}`).join(",")}
                  </Badge>
                ) : null}
                <span className="flow-task-title">{task.title}</span>
                {task.owner ? (
                  ownerTarget ? (
                    <button
                      type="button"
                      className="flow-task-owner is-link font-mono"
                      data-flow-task-owner={task.owner}
                      onClick={() => onSelect(ownerTarget)}
                      title={`定位 ${ownerTarget}`}
                    >
                      @{task.owner}
                    </button>
                  ) : (
                    <span className="flow-task-owner font-mono">
                      @{task.owner}
                    </span>
                  )
                ) : null}
                {task.verifyCmd ? (
                  <span
                    className="flow-verify-cmd font-mono"
                    data-flow-verify-cmd={task.verifyCmd}
                    title={
                      task.verifyCwd
                        ? `${task.verifyCmd}\n${task.verifyCwd}`
                        : task.verifyCmd
                    }
                  >
                    <Terminal className="h-2.5 w-2.5" />
                    {task.verifyCmd}
                  </span>
                ) : null}
                {task.result ? (
                  <button
                    type="button"
                    className="flow-task-toggle"
                    aria-expanded={expanded}
                    onClick={() => onToggleTask(task.id)}
                    data-flow-task-toggle={task.id}
                  >
                    {expanded ? "收起结果" : "展开结果"}
                  </button>
                ) : null}
              </div>
              {task.result && expanded ? (
                <pre className="flow-task-result" data-flow-task-result={task.id}>
                  {task.result}
                </pre>
              ) : null}
            </div>
            {treeNode.children.length > 0 ? (
              <TaskTreeRows
                nodes={treeNode.children}
                expandedTasks={expandedTasks}
                onToggleTask={onToggleTask}
                resolveOwner={resolveOwner}
                onSelect={onSelect}
                activeTopic={activeTopic}
              />
            ) : null}
          </div>
        );
      })}
    </>
  );
}

export function BoardPostCard({
  entry,
  depth,
  expanded,
  active,
  authorTarget,
  onToggle,
  onSelectAuthor,
}: {
  entry: BoardEntry;
  depth: number;
  expanded: boolean;
  active: boolean;
  authorTarget: string | null;
  onToggle: () => void;
  onSelectAuthor: (name: string) => void;
}) {
  return (
    <article
      className={cn(
        "flow-post",
        active && "is-active",
        depth > 0 && "is-reply",
      )}
      style={{ marginLeft: `${Math.min(depth, 3) * 16}px` }}
      data-flow-post={entry.seq}
      data-post-depth={Math.min(depth, 3)}
    >
      <header className="flow-post-head">
        <span className="flow-post-seq font-mono tabular">#{entry.seq}</span>
        {authorTarget ? (
          <button
            type="button"
            className="flow-post-author is-link"
            data-flow-author={entry.from}
            onClick={(event) => {
              event.stopPropagation();
              onSelectAuthor(authorTarget);
            }}
            title={`定位分支 ${authorTarget}`}
          >
            {entry.from}
          </button>
        ) : (
          <span className="flow-post-author" data-flow-author={entry.from}>
            {entry.from}
          </span>
        )}
        <Badge tone={postKindTone(entry.kind)} mono>
          {entry.kind || "note"}
        </Badge>
        {entry.replyTo ? (
          <span className="flow-post-ref font-mono">re:#{entry.replyTo}</span>
        ) : null}
        {entry.taskId ? (
          <span className="flow-post-ref font-mono">T#{entry.taskId}</span>
        ) : null}
        {entry.time ? (
          <span className="flow-post-time font-mono tabular">{entry.time}</span>
        ) : null}
      </header>
      <button
        type="button"
        className={cn(
          "flow-post-text",
          !expanded && "is-collapsed",
        )}
        aria-expanded={expanded}
        onClick={onToggle}
        data-flow-post-toggle={entry.seq}
        title={expanded ? "收起正文" : "展开完整正文"}
      >
        {entry.text || "（空消息）"}
      </button>
    </article>
  );
}


export function StageStepper({ stages }: { stages: OrchestrationStage[] }) {
  const byKey = new Map(stages.map((stage) => [stage.key, stage]));
  return (
    <ol className="flow-stages" aria-label="编排阶段">
      {STAGE_ORDER.map((key, index) => {
        const stage = byKey.get(key);
        const status: OrchestrationStageStatus = stage?.status || "idle";
        return (
          <li
            key={key}
            className={cn("flow-stage", `is-${status}`)}
            data-flow-stage={key}
            data-status={status}
            title={stage?.label || STAGE_LABELS[key]}
          >
            <span className="flow-stage-index font-mono tabular">
              {index + 1}
            </span>
            <span className="flow-stage-copy">
              <span className="flow-stage-label">
                {STAGE_LABELS[key]}
              </span>
              <span className="flow-stage-detail">
                {stage?.detail || "—"}
              </span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

// [INPUT]: 依赖 ../hooks/use-virtual-window、../lib/tree、../lib/format 与 ../store/use-dashboard-store
// [OUTPUT]: 导出 TreeView 虚拟化层级树视图（支持多级父子话题折叠展开、家族状态徽章与更新时间对齐展示）
// [POS]: dashboard/web/src/components 的树形拓扑主视图，适合深层嵌套分支与全量话题线性巡检
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { memo, useCallback, useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  GitBranch,
  Network,
} from "lucide-react";

import { useVirtualWindow } from "../hooks/use-virtual-window";
import {
  filterTopicTree,
  buildTopicTree,
  countTreeNodes,
  type TopicTreeNode,
} from "../lib/tree";
import {
  displayValue,
  formatRelativeTime,
  statusLabel,
  statusTone,
} from "../lib/format";
import { cn } from "../lib/utils";
import { useDashboardStore } from "../store/use-dashboard-store";
import type { TopicSummary } from "../types";
import { Badge, EmptyState } from "./ui/primitives";

interface FlatTreeRow {
  node: TopicTreeNode;
  depth: number;
}

function flattenVisibleTree(
  nodes: TopicTreeNode[],
  collapsed: Set<string>,
  depth = 0,
  out: FlatTreeRow[] = [],
) {
  for (const node of nodes) {
    out.push({ node, depth });
    if (node.children.length > 0 && !collapsed.has(node.name)) {
      flattenVisibleTree(node.children, collapsed, depth + 1, out);
    }
  }
  return out;
}

const TreeRow = memo(function TreeRow({
  node,
  depth,
  isCollapsed,
  onToggle,
  selected,
  onSelect,
}: {
  node: TopicTreeNode;
  depth: number;
  isCollapsed: boolean;
  onToggle: (name: string) => void;
  selected: boolean;
  onSelect: (name: string) => void;
}) {
  const hasChildren = node.children.length > 0;
  const effectiveStatus =
    hasChildren && node.rollup ? node.rollup.effectiveStatus : node.status;
  const activeBranchCount = hasChildren && node.rollup ? node.rollup.counts.running : 0;
  return (
    <div
      className={cn(
        "tree-row",
        selected && "is-selected",
        `tone-${statusTone(effectiveStatus)}`,
      )}
      style={{ paddingLeft: `${10 + depth * 18}px` }}
      onClick={() => onSelect(node.name)}
    >
      <button
        type="button"
        className="tree-twisty"
        aria-label={isCollapsed ? "展开分支" : "折叠分支"}
        disabled={!hasChildren}
        onClick={(event) => {
          event.stopPropagation();
          if (hasChildren) onToggle(node.name);
        }}
      >
        {hasChildren ? (
          isCollapsed ? (
            <ChevronRight className="h-3.5 w-3.5" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5" />
          )
        ) : (
          <span className="h-1 w-1 rounded-full bg-[var(--border-strong)]" />
        )}
      </button>
      <span className="tree-icon">
        {hasChildren ? (
          <GitBranch className="h-3.5 w-3.5" />
        ) : (
          <Network className="h-3.5 w-3.5" />
        )}
      </span>
      <div className="min-w-0 flex-1">
        <div
          className="tree-topic-name"
          title={
            node.displayTitle ? `${node.displayTitle}\n${node.name}` : node.name
          }
        >
          {node.displayTitle || node.name}
        </div>
        <div className="tree-topic-sub">
          {node.displayTitle ? (
            <>
              <span className="font-mono">{node.name}</span>
              <span>·</span>
            </>
          ) : null}
          <span>{displayValue(node.agent, "agent?")}</span>
          <span>/</span>
          <span>{displayValue(node.repoName, "repo?")}</span>
          {hasChildren && (
            <span>
              · {node.children.length} branches
              {activeBranchCount > 0 ? ` (${activeBranchCount} 运行中)` : ""}
            </span>
          )}
          {node.displaySummary ? (
            <span className="truncate text-[var(--muted-foreground)]">
              · {node.displaySummary}
            </span>
          ) : null}
        </div>
      </div>
      <Badge tone={statusTone(effectiveStatus)} mono>
        {statusLabel(effectiveStatus)}
      </Badge>
      <span className="tree-updated font-mono tabular">
        {formatRelativeTime(
          (hasChildren && node.rollup?.latestUpdatedAt) || node.updatedAt,
        )}
      </span>
    </div>
  );
});

export function TreeView({
  topics,
  onSelect,
}: {
  topics: TopicSummary[];
  onSelect: (name: string) => void;
}) {
  const filters = useDashboardStore((state) => state.filters);
  const boardScope = useDashboardStore((state) => state.boardScope);
  const selectedTopic = useDashboardStore((state) => state.selectedTopic);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const forest = useMemo(() => {
    const roots = buildTopicTree(topics);
    const scoped =
      boardScope === "orchestrated"
        ? roots.filter((node) => node.children.length > 0)
        : roots;
    return filterTopicTree(scoped, filters);
  }, [boardScope, filters, topics]);
  const count = useMemo(() => countTreeNodes(forest), [forest]);
  const flatRows = useMemo(
    () => flattenVisibleTree(forest, collapsed),
    [forest, collapsed],
  );

  const virtual = useVirtualWindow({
    count: flatRows.length,
    estimateHeight: 54,
    overscan: 8,
    threshold: 36,
  });
  const visibleRows = useMemo(
    () =>
      virtual.virtualized
        ? flatRows.slice(virtual.start, virtual.end)
        : flatRows,
    [flatRows, virtual.end, virtual.start, virtual.virtualized],
  );

  const toggle = useCallback((name: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }, []);

  return (
    <div
      ref={virtual.containerRef}
      className="tree-view scroll-stable"
      data-peer-board
    >
      <header className="tree-header">
        <div>
          <span className="tree-title">Topic hierarchy</span>
          <span className="tree-caption">父子分支与实时状态</span>
        </div>
        <span className="font-mono text-[11px] tabular text-[var(--subtle-foreground)]">
          {count} visible
        </span>
      </header>
      {flatRows.length ? (
        <div
          className="tree-list"
          style={
            virtual.virtualized
              ? {
                  paddingTop: `${virtual.topPad}px`,
                  paddingBottom: `${virtual.bottomPad}px`,
                }
              : undefined
          }
        >
          {visibleRows.map(({ node, depth }) => (
            <TreeRow
              key={node.name}
              node={node}
              depth={depth}
              isCollapsed={collapsed.has(node.name)}
              onToggle={toggle}
              selected={selectedTopic === node.name}
              onSelect={onSelect}
            />
          ))}
        </div>
      ) : (
        <div className="p-4">
          <EmptyState
            title="没有匹配话题"
            description="调整搜索、agent 或 repo 筛选条件。"
          />
        </div>
      )}
    </div>
  );
}

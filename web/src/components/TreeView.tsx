import { useMemo, useState } from "react";
import {
  Bot,
  ChevronDown,
  ChevronRight,
  FolderGit2,
  GitBranch,
  Network,
} from "lucide-react";

import { filterTopicTree, buildTopicTree, countTreeNodes, type TopicTreeNode } from "../lib/tree";
import { displayValue, formatRelativeTime, statusLabel, statusTone } from "../lib/format";
import { cn } from "../lib/utils";
import { useDashboardStore } from "../store/use-dashboard-store";
import type { TopicSummary } from "../types";
import { Badge, EmptyState } from "./ui/primitives";

function TreeRow({
  node,
  depth,
  collapsed,
  onToggle,
  selectedTopic,
  onSelect,
}: {
  node: TopicTreeNode;
  depth: number;
  collapsed: Set<string>;
  onToggle: (name: string) => void;
  selectedTopic: string | null;
  onSelect: (name: string) => void;
}) {
  const hasChildren = node.children.length > 0;
  const isCollapsed = collapsed.has(node.name);
  return (
    <>
      <div
        className={cn(
          "tree-row",
          selectedTopic === node.name && "is-selected",
          `tone-${statusTone(node.status)}`,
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
          <div className="tree-topic-name">{node.name}</div>
          <div className="tree-topic-sub">
            <span>{displayValue(node.agent, "agent?")}</span>
            <span>/</span>
            <span>{displayValue(node.repoName, "repo?")}</span>
            {hasChildren && <span>· {node.children.length} branches</span>}
          </div>
        </div>
        <Badge tone={statusTone(node.status)} mono>
          {statusLabel(node.status)}
        </Badge>
        <span className="tree-updated font-mono tabular">
          {formatRelativeTime(node.updatedAt)}
        </span>
      </div>
      {!isCollapsed &&
        node.children.map((child) => (
          <TreeRow
            key={child.name}
            node={child}
            depth={depth + 1}
            collapsed={collapsed}
            onToggle={onToggle}
            selectedTopic={selectedTopic}
            onSelect={onSelect}
          />
        ))}
    </>
  );
}

export function TreeView({
  topics,
  onSelect,
}: {
  topics: TopicSummary[];
  onSelect: (name: string) => void;
}) {
  const filters = useDashboardStore((state) => state.filters);
  const selectedTopic = useDashboardStore((state) => state.selectedTopic);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const forest = useMemo(
    () => filterTopicTree(buildTopicTree(topics), filters),
    [filters, topics],
  );
  const count = countTreeNodes(forest);

  function toggle(name: string) {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  return (
    <div className="tree-view scroll-stable" data-peer-board>
      <header className="tree-header">
        <div>
          <span className="tree-title">Topic hierarchy</span>
          <span className="tree-caption">父子分支与实时状态</span>
        </div>
        <span className="font-mono text-[11px] tabular text-[var(--subtle-foreground)]">
          {count} visible
        </span>
      </header>
      {forest.length ? (
        <div className="tree-list">
          {forest.map((node) => (
            <TreeRow
              key={node.name}
              node={node}
              depth={0}
              collapsed={collapsed}
              onToggle={toggle}
              selectedTopic={selectedTopic}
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

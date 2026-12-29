// [INPUT]: 依赖 lucide-react、../lib/filters、../lib/hierarchy、../lib/format 的 resolveDefaultModelRoute 与 ../store/use-dashboard-store
// [OUTPUT]: 导出 TopBar 双层紧凑顶栏（品牌与实时连接态、Board/Tree/Canvas 视图切换、多维过滤条与并发/锁/按 default_agent 解析的模型遥测徽章）
// [POS]: dashboard/web/src/components 的全局导航与筛选控制栏，固定挂载于 Dashboard 顶部
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import {
  Activity,
  Bot,
  FilterX,
  GitBranch,
  Layers,
  LayoutGrid,
  ListTree,
  LockKeyhole,
  Moon,
  Network,
  PanelRightClose,
  PanelRightOpen,
  Search,
  Sun,
  TriangleAlert,
  Waypoints,
  Workflow,
  Wrench,
} from "lucide-react";
import { useMemo, type RefObject } from "react";

import { countActiveAlerts, filterTopics } from "../lib/filters";
import {
  buildTopicHierarchy,
  hasPeerCollaboration,
  matchRootFamily,
} from "../lib/hierarchy";
import { resolveDefaultModelRoute } from "../lib/format";
import { cn } from "../lib/utils";
import { useDashboardStore } from "../store/use-dashboard-store";
import type { Overview } from "../types";
import type { ConnectionState } from "../hooks/use-overview-stream";
import { Button, IconButton, Input, Select } from "./ui/primitives";

const REQUIRED_LOCKS = ["phone", "deploy", "mac-gpu"] as const;

export function TopBar({
  overview,
  connection,
  agentOptions,
  repoOptions,
  onGc,
  onToggleInspector,
  searchInputRef,
}: {
  overview: Overview | null;
  connection: ConnectionState;
  agentOptions: string[];
  repoOptions: string[];
  onGc: () => void;
  onToggleInspector: () => void;
  searchInputRef: RefObject<HTMLInputElement | null>;
}) {
  const theme = useDashboardStore((state) => state.theme);
  const view = useDashboardStore((state) => state.view);
  const boardScope = useDashboardStore((state) => state.boardScope);
  const filters = useDashboardStore((state) => state.filters);
  const toggleTheme = useDashboardStore((state) => state.toggleTheme);
  const setView = useDashboardStore((state) => state.setView);
  const setBoardScope = useDashboardStore((state) => state.setBoardScope);
  const setFilter = useDashboardStore((state) => state.setFilter);
  const resetFilters = useDashboardStore((state) => state.resetFilters);
  const inspectorOpen = useDashboardStore((state) => state.inspectorOpen);
  const topics = overview?.topics || [];
  const hierarchy = useMemo(() => buildTopicHierarchy(topics), [topics]);
  const rootCount = hierarchy.roots.length;
  const orchestratedRoots = useMemo(
    () =>
      hierarchy.roots.filter((root) =>
        hasPeerCollaboration(root, hierarchy.rollups.get(root.name)),
      ),
    [hierarchy],
  );
  const orchestratedCount = orchestratedRoots.length;
  const soloRootCount = Math.max(0, rootCount - orchestratedCount);
  const childCount = Math.max(0, topics.length - rootCount);
  const alerts = countActiveAlerts(topics);
  const filtersActive =
    Boolean(filters.query.trim()) ||
    filters.agent !== "all" ||
    filters.repo !== "all" ||
    filters.attentionOnly;
  const scopedTotals = useMemo(() => {
    if (boardScope === "orchestrated") {
      const matched = orchestratedRoots.filter(
        (root) =>
          matchRootFamily(root, hierarchy.rollups.get(root.name), filters)
            .matched,
      ).length;
      return { visible: matched, total: orchestratedCount };
    }
    if (
      (view === "board" && boardScope === "roots") ||
      view === "canvas"
    ) {
      const matched = hierarchy.roots.filter(
        (root) =>
          matchRootFamily(root, hierarchy.rollups.get(root.name), filters)
            .matched,
      ).length;
      return { visible: matched, total: rootCount };
    }
    return {
      visible: filterTopics(topics, filters).length,
      total: topics.length,
    };
  }, [
    boardScope,
    filters,
    hierarchy,
    orchestratedCount,
    orchestratedRoots,
    rootCount,
    topics,
    view,
  ]);
  const locks = overview?.locks || [];
  const lockStates = REQUIRED_LOCKS.map((resource) => ({
    resource,
    lock: locks.find((item) => item.resource === resource) || null,
  }));
  const occupiedLocks = lockStates.filter((item) => item.lock?.alive);
  const staleLocks = lockStates.filter(
    (item) => item.lock && !item.lock.alive,
  );
  const lockLabel =
    occupiedLocks.length > 0
      ? occupiedLocks.map((item) => item.resource).join(" · ")
      : staleLocks.length > 0
        ? `${staleLocks.map((item) => item.resource).join(" · ")} stale`
        : `锁 0/${REQUIRED_LOCKS.length}`;
  const lockTitle = lockStates
    .map(({ resource, lock }) =>
      lock
        ? `${resource}: ${lock.alive ? "locked" : "stale"} · ${lock.topic || "unknown"} · pid ${lock.pid ?? "—"}`
        : `${resource}: free`,
    )
    .join("\n");
  const modelRoute = resolveDefaultModelRoute(overview?.config);

  return (
    <header className="topbar">
      <div className="topbar-primary">
        <div className="brand-shell" data-topbar-item="brand">
          <span className="brand-mark" aria-hidden="true">
            <Waypoints className="h-4 w-4" strokeWidth={1.7} />
          </span>
          <span className="brand-title">peer/dashboard</span>
          <span
            className={cn(
              "connection-pill",
              connection === "live" ? "is-live" : "is-reconnecting",
            )}
          >
            <span className="connection-dot" />
            {connection === "live" ? "LIVE" : "SYNC"}
          </span>
        </div>

        <div className="topbar-primary-actions">
          <div className="segmented-control" aria-label="视图切换">
            <button
              type="button"
              className={cn("segmented-item", view === "board" && "is-active")}
              data-topbar-item="view-board"
              onClick={() => setView("board")}
              title="看板视图"
            >
              <LayoutGrid className="h-3 w-3" />
              <span>Board</span>
            </button>
            <button
              type="button"
              className={cn("segmented-item", view === "tree" && "is-active")}
              data-topbar-item="view-tree"
              onClick={() => setView("tree")}
              title="树形视图"
            >
              <ListTree className="h-3 w-3" />
              <span>Tree</span>
            </button>
            <button
              type="button"
              className={cn("segmented-item", view === "canvas" && "is-active")}
              data-topbar-item="view-canvas"
              onClick={() => setView("canvas")}
              title="无限画布 · 实时 Agent 编排流程全景"
            >
              <Workflow className="h-3 w-3" />
              <span>Canvas</span>
            </button>
          </div>

          <IconButton
            label={theme === "dark" ? "切换亮色主题" : "切换暗色主题"}
            data-topbar-item="theme"
            onClick={toggleTheme}
          >
            {theme === "dark" ? (
              <Sun className="h-3.5 w-3.5" />
            ) : (
              <Moon className="h-3.5 w-3.5" />
            )}
          </IconButton>

          <IconButton
            label={inspectorOpen ? "收起检视器" : "展开检视器"}
            data-topbar-item="inspector"
            onClick={onToggleInspector}
          >
            {inspectorOpen ? (
              <PanelRightClose className="h-3.5 w-3.5" />
            ) : (
              <PanelRightOpen className="h-3.5 w-3.5" />
            )}
          </IconButton>

          <Button
            variant="secondary"
            size="sm"
            data-topbar-item="gc"
            onClick={onGc}
          >
            <Wrench className="h-3.5 w-3.5" />
            GC
          </Button>
        </div>
      </div>

      <div className="topbar-secondary">
        <div className="topbar-filters">
          <label className="search-shell" data-topbar-item="search">
            <Search className="h-3.5 w-3.5 shrink-0 text-[var(--subtle-foreground)]" />
            <Input
              ref={searchInputRef}
              className="h-7 min-w-0 flex-1 border-0 bg-transparent px-0"
              value={filters.query}
              placeholder="搜索话题、agent、repo、cwd"
              aria-label="全局搜索"
              onChange={(event) => setFilter({ query: event.target.value })}
            />
          </label>

          <Select
            aria-label="Agent 筛选"
            title="按 Agent 筛选"
            data-topbar-item="agent-filter"
            value={filters.agent}
            onChange={(event) => setFilter({ agent: event.target.value })}
          >
            <option value="all">全部 agent</option>
            {agentOptions.map((agent) => (
              <option key={agent} value={agent}>
                {agent}
              </option>
            ))}
          </Select>

          <Select
            aria-label="仓库筛选"
            title="按仓库筛选"
            data-topbar-item="repo-filter"
            value={filters.repo}
            onChange={(event) => setFilter({ repo: event.target.value })}
          >
            <option value="all">全部 repo</option>
            {repoOptions.map((repo) => (
              <option key={repo} value={repo}>
                {repo}
              </option>
            ))}
          </Select>

          <div
            className="segmented-control scope-control"
            role="group"
            aria-label="看板层级切换"
            data-topbar-item="board-scope"
          >
            <button
              type="button"
              className={cn(
                "segmented-item",
                boardScope === "orchestrated" && "is-active",
              )}
              data-board-scope="orchestrated"
              aria-pressed={boardScope === "orchestrated"}
              title={`仅显示含子 Peer 的多路主任务（${orchestratedCount} 个，隐藏 ${soloRootCount} 个无子 Peer 的单体主话题）`}
              onClick={() => setBoardScope("orchestrated")}
            >
              <Network className="h-3 w-3" />
              <span>含子Peer</span>
            </button>
            <button
              type="button"
              className={cn(
                "segmented-item",
                (view !== "board"
                  ? boardScope !== "orchestrated"
                  : boardScope === "roots") && "is-active",
              )}
              data-board-scope="roots"
              aria-pressed={
                view !== "board"
                  ? boardScope !== "orchestrated"
                  : boardScope === "roots"
              }
              title={`按主任务聚合（${rootCount} 个主任务，${childCount} 个子 Agent 内嵌在卡片内）`}
              onClick={() => setBoardScope("roots")}
            >
              <Layers className="h-3 w-3" />
              <span>主任务</span>
            </button>
            {view === "board" && (
              <button
                type="button"
                className={cn(
                  "segmented-item",
                  boardScope === "all" && "is-active",
                )}
                data-board-scope="all"
                aria-pressed={boardScope === "all"}
                title={`平铺全部话题（共 ${topics.length} 个，含 ${childCount} 个子 Agent）`}
                onClick={() => setBoardScope("all")}
              >
                <GitBranch className="h-3 w-3" />
                <span>全部</span>
              </button>
            )}
          </div>

          {filtersActive && (
            <button
              type="button"
              className="filter-status"
              data-topbar-item="filter-status"
              onClick={resetFilters}
              title="清除搜索、Agent、Repo 和活跃告警筛选"
            >
              <FilterX className="h-3 w-3" />
              <span className="font-mono tabular">
                命中 {scopedTotals.visible}/{scopedTotals.total}
              </span>
              <span>重置</span>
            </button>
          )}
        </div>

        <div className="topbar-telemetry">
          <span
            className="telemetry-pill font-mono tabular"
            data-topbar-item="capacity"
            title={`并发 ${overview?.concurrency.running ?? "—"} / ${overview?.concurrency.limit ?? "—"}`}
          >
            <Activity className="h-3 w-3 text-[var(--green)]" />
            {overview?.concurrency.running ?? "—"}/
            {overview?.concurrency.limit ?? "—"}
          </span>

          <button
            type="button"
            className={cn(
              "telemetry-pill",
              alerts > 0 && "has-alert",
              filters.attentionOnly && "is-active",
            )}
            data-topbar-item="alerts"
            title={`${alerts} 个活跃告警；点击筛选 Attention 列`}
            onClick={() =>
              setFilter({ attentionOnly: !filters.attentionOnly })
            }
          >
            <TriangleAlert className="h-3 w-3" />
            <span className="font-mono tabular">{alerts} 告警</span>
          </button>

          <span
            className={cn(
              "telemetry-pill",
              occupiedLocks.length > 0 && "is-busy",
              staleLocks.length > 0 && "has-alert",
            )}
            data-topbar-item="locks"
            title={lockTitle}
          >
            <LockKeyhole className="h-3 w-3" />
            <span className="font-mono tabular">{lockLabel}</span>
          </span>

          <span
            className="telemetry-pill telemetry-model"
            data-topbar-item="model"
            title={modelRoute.fullTitle}
          >
            <Bot className="h-3 w-3 shrink-0 text-[var(--subtle-foreground)]" />
            <span className="model-route-label font-mono">{modelRoute.label}</span>
          </span>
        </div>
      </div>
    </header>
  );
}

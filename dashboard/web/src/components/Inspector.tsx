// [INPUT]: 依赖 @dnd-kit/core、../hooks/use-topic-detail、./InspectorHeader、./InspectorLiveTab、./InspectorTabs、./InspectorComposer 与懒加载 ./FlowView
// [OUTPUT]: 导出 Inspector 单实例飞书式无极钻取详情抽屉（含前进后退、层级滚动记忆、标签拖拽排序、随黑板与 worktree 状态刷新的静默详情、交互控制面与运维确认弹窗）
// [POS]: dashboard/web/src/components 的右侧详情主容器，由 InspectorDock 注入路由栈上下文与展开态控制
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  horizontalListSortingStrategy,
  sortableKeyboardCoordinates,
} from "@dnd-kit/sortable";
import { AlertCircle, ArrowUpRight, LoaderCircle } from "lucide-react";

import type { LatestEventMap } from "../hooks/use-latest-events";
import { useTopicCloseActions } from "../hooks/use-topic-close-actions";
import { useTopicDetail } from "../hooks/use-topic-detail";
import { killChild } from "../lib/api";
import { buildScopeLookup, resolveTopicHost } from "../lib/host-scope";
import {
  defaultInspectorTab,
  orderInspectorTabs,
  type InspectorTab,
} from "../lib/inspector";
import { buildFamilyLiveProgress } from "../lib/live-progress";
import { errorMessage } from "../lib/utils";
import { useDashboardStore, type NavTransition } from "../store/use-dashboard-store";
import { useToastStore } from "../store/use-toast-store";
import type { ScopeState, TopicSummary } from "../types";
import { InspectorComposer } from "./InspectorComposer";
import { InspectorHeader } from "./InspectorHeader";
import { LiveTab } from "./InspectorLiveTab";
import {
  BoardSection,
  BranchesTab,
  PlanTab,
  SortableInspectorTab,
  TAB_LABEL_MAP,
  TranscriptTab,
} from "./InspectorTabs";
import { ConfirmDialog } from "./ui/dialogs";
import { Button, EmptyState } from "./ui/primitives";

const FlowView = lazy(() =>
  import("./FlowView").then((module) => ({ default: module.FlowView })),
);

type PendingOperation = { type: "kill"; pid: number; command: string };

export function Inspector({
  topics,
  scopes,
  latestEvents,
  selectedTopic,
  highlightedTopic,
  parentPaneTopic,
  paneDepth = 0,
  drillNonce = 0,
  navTransition,
  routeNav,
  paneRole = "primary",
  overviewGeneratedAt,
  wide = false,
  onToggleWide,
  onSelect,
  onDrill,
  onRefresh,
  onCollapse,
  closeLabel = "收起检视器",
}: {
  topics: TopicSummary[];
  scopes?: ScopeState[];
  latestEvents?: LatestEventMap;
  selectedTopic: string | null;
  highlightedTopic?: string | null;
  parentPaneTopic?: string | null;
  paneDepth?: number;
  drillNonce?: number;
  navTransition?: NavTransition;
  routeNav?: ReactNode;
  paneRole?: "primary" | "drilled";
  overviewGeneratedAt?: string | null;
  wide?: boolean;
  onToggleWide?: () => void;
  onSelect: (name: string) => void;
  onDrill?: (name: string) => void;
  onRefresh: () => void;
  onCollapse: () => void;
  closeLabel?: string;
}) {
  const drillTo = onDrill || onSelect;
  const [tab, setTab] = useState<InspectorTab>("live");
  const activeTopic = useRef<string | null>(null);
  const manualTab = useRef(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const layerMemoryRef = useRef<
    Map<string, { tab: InspectorTab; scrollTop: number }>
  >(new Map());
  const currentLayerKeyRef = useRef<string | null>(null);
  const pendingRestoreScrollRef = useRef<number | null>(null);
  const [pending, setPending] = useState<PendingOperation | null>(null);
  const [busy, setBusy] = useState(false);
  const notify = useToastStore((state) => state.notify);
  const inspectorTabOrder = useDashboardStore((state) => state.inspectorTabOrder);
  const moveInspectorTab = useDashboardStore((state) => state.moveInspectorTab);
  const orderedTabs = useMemo(
    () => orderInspectorTabs(inspectorTabOrder),
    [inspectorTabOrder],
  );
  const tabSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  function handleTabDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    moveInspectorTab(active.id as InspectorTab, over.id as InspectorTab);
  }
  const summary = topics.find((topic) => topic.name === selectedTopic) || null;
  const boardSignal = summary?.boardSummary
    ? `:${summary.boardSummary.posts}:${summary.boardSummary.tasksDone}/${summary.boardSummary.tasksTotal}:${summary.boardSummary.convergeState ?? ""}`
    : "";
  const worktreeSignal = summary?.worktreeState
    ? `:${summary.worktreeState}`
    : "";
  const detailRefreshSignal = summary
    ? `${summary.status}:${summary.turns}:${summary.running?.latestLogFile || ""}${boardSignal}${worktreeSignal}`
    : null;
  const { detail, loading, error, reload } = useTopicDetail(
    selectedTopic,
    detailRefreshSignal,
  );
  const closeActions = useTopicCloseActions(() => {
    reload();
    onRefresh();
  });
  const topic = detail?.topic
    ? { ...detail.topic, ...(summary || {}) }
    : summary;
  const scopeLookup = useMemo(() => buildScopeLookup(scopes), [scopes]);
  const hostInfo = useMemo(
    () => (topic && !topic.parent ? resolveTopicHost(topic, scopeLookup) : null),
    [scopeLookup, topic],
  );
  const branches = useMemo(() => {
    if (!topic) return [];
    const names = new Set(topic.branches);
    return topics.filter(
      (item) => item.parent === topic.name || names.has(item.name),
    );
  }, [topic, topics]);
  const familyProgress = useMemo(
    () =>
      topic
        ? buildFamilyLiveProgress(
            topic,
            topics,
            latestEvents,
            detail?.boardTasks,
            detail?.boardEntries,
          )
        : null,
    [detail?.boardEntries, detail?.boardTasks, latestEvents, topic, topics],
  );
  const parentTopic = useMemo(
    () =>
      topic?.parent
        ? topics.find((item) => item.name === topic.parent) || null
        : null,
    [topic?.parent, topics],
  );
  const hasActiveDescendants = Boolean(familyProgress?.hasActiveDescendants);
  const familySignature = useMemo(() => {
    if (!topic) return overviewGeneratedAt ?? null;
    const rootName = topic.parent || topic.name;
    const parts: string[] = [];
    for (const item of topics) {
      if (item.name === rootName || item.parent === rootName) {
        parts.push(
          `${item.name}:${item.status}:${item.updatedAt ?? ""}:${item.turns}:${item.boardSummary?.posts ?? 0}:${item.boardSummary?.tasksDone ?? 0}/${item.boardSummary?.tasksTotal ?? 0}:${item.boardSummary?.convergeState ?? ""}:${item.worktreeState ?? ""}`,
        );
      }
    }
    return parts.length > 0 ? parts.join("|") : (overviewGeneratedAt ?? null);
  }, [overviewGeneratedAt, topic, topics]);

  const topicBranchCount = topic?.branches?.length ?? 0;
  const parentSummary = parentPaneTopic
    ? topics.find((item) => item.name === parentPaneTopic) || null
    : null;
  const sameFamilyAsParent = Boolean(
    topic &&
      parentPaneTopic &&
      (topic.name === parentPaneTopic ||
        parentSummary?.parent === topic.name ||
        (topic.parent && topic.parent === parentSummary?.parent)),
  );
  const transitionSeq = navTransition?.seq ?? drillNonce;
  const transitionKind = navTransition?.kind ?? "push";
  const layerKey = topic ? `${paneDepth}:${topic.name}` : null;
  const slotKey = topic
    ? paneRole === "drilled" || navTransition
      ? `${topic.name}@${paneDepth}:${transitionSeq}`
      : topic.name
    : null;

  useEffect(() => {
    if (!topic || !slotKey || !layerKey) {
      activeTopic.current = null;
      currentLayerKeyRef.current = null;
      manualTab.current = false;
      return;
    }
    if (activeTopic.current !== slotKey) {
      // Snapshot outgoing layer scroll before switching
      if (currentLayerKeyRef.current && bodyRef.current) {
        const existing = layerMemoryRef.current.get(currentLayerKeyRef.current);
        if (existing) {
          existing.scrollTop = bodyRef.current.scrollTop;
        }
      }
      activeTopic.current = slotKey;
      currentLayerKeyRef.current = layerKey;

      const remembered =
        transitionKind === "restore"
          ? layerMemoryRef.current.get(layerKey)
          : undefined;
      if (remembered) {
        manualTab.current = true;
        pendingRestoreScrollRef.current = remembered.scrollTop;
        setTab(remembered.tab);
      } else {
        manualTab.current = false;
        pendingRestoreScrollRef.current = 0;
        setTab(
          defaultInspectorTab(topic, detail, {
            role: paneRole,
            sameFamilyAsParent,
            hasActiveDescendants,
          }),
        );
      }
      return;
    }
    if (!manualTab.current) {
      setTab(
        defaultInspectorTab(topic, detail, {
          role: paneRole,
          sameFamilyAsParent,
          hasActiveDescendants,
        }),
      );
    }
  }, [
    detail,
    hasActiveDescendants,
    layerKey,
    paneRole,
    sameFamilyAsParent,
    slotKey,
    topic?.hasBoard,
    topic?.hasPlan,
    topic?.name,
    topic?.parent,
    topic?.status,
    topicBranchCount,
    transitionKind,
  ]);

  // Persist current layer's active tab in memory (bounded to 64 layers)
  useEffect(() => {
    if (!layerKey) return;
    const map = layerMemoryRef.current;
    const prev = map.get(layerKey);
    map.delete(layerKey);
    map.set(layerKey, {
      tab,
      scrollTop: bodyRef.current?.scrollTop ?? prev?.scrollTop ?? 0,
    });
    if (map.size > 64) {
      const oldest = map.keys().next().value;
      if (oldest) map.delete(oldest);
    }
  }, [layerKey, tab]);

  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const targetScroll = pendingRestoreScrollRef.current ?? 0;
    pendingRestoreScrollRef.current = null;
    if (targetScroll > 0 && typeof window.requestAnimationFrame === "function") {
      const frame = window.requestAnimationFrame(() => {
        if (bodyRef.current) bodyRef.current.scrollTop = targetScroll;
      });
      return () => window.cancelAnimationFrame(frame);
    }
    el.scrollTop = targetScroll;
  }, [tab, slotKey]);

  async function executeOperation() {
    if (!pending || !topic || busy) return;
    setBusy(true);
    try {
      const result = await killChild(topic.name, pending.pid);
      notify(result.message || `已终止 PID ${pending.pid}`, "success");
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

  const openOperation =
    pending?.type === "kill"
      ? {
          title: "终止子进程",
          description: `将向 PID ${pending.pid} 发送 SIGTERM。`,
          detail: pending.command,
          label: "确认终止",
        }
      : null;

  return (
    <aside className="inspector" data-inspector-topic={topic.name}>
      <InspectorHeader
        topic={topic}
        routeNav={routeNav}
        hostInfo={hostInfo}
        familyProgress={familyProgress}
        wide={wide}
        onToggleWide={onToggleWide}
        closeLabel={closeLabel}
        onRequestClose={closeActions.requestTopicClose}
        onCollapse={onCollapse}
      />

      <DndContext
        sensors={tabSensors}
        collisionDetection={closestCenter}
        onDragEnd={handleTabDragEnd}
      >
        <SortableContext
          items={orderedTabs}
          strategy={horizontalListSortingStrategy}
        >
          <nav
            className="inspector-tabs"
            aria-label="Inspector tabs"
            role="tablist"
          >
            {orderedTabs.map((tabId) => {
              const count =
                tabId === "live"
                  ? familyProgress?.counts.active
                    ? `${familyProgress.counts.active}`
                    : detail?.rounds.length
                      ? detail.rounds.length
                      : null
                  : tabId === "flow" && (branches.length > 0 || topic.parent)
                    ? branches.length > 0
                      ? branches.length + 1
                      : "↑"
                    : tabId === "transcript" && detail?.turns.length
                      ? detail.turns.length
                      : tabId === "branches" && branches.length
                        ? branches.length
                        : null;
              return (
                <SortableInspectorTab
                  key={tabId}
                  id={tabId}
                  label={TAB_LABEL_MAP[tabId]}
                  active={tab === tabId}
                  count={count}
                  onSelect={() => {
                    manualTab.current = true;
                    setTab(tabId);
                  }}
                />
              );
            })}
          </nav>
        </SortableContext>
      </DndContext>

      <div
        ref={bodyRef}
        className="inspector-body scroll-stable"
        onScroll={(event) => {
          if (!currentLayerKeyRef.current) return;
          const entry = layerMemoryRef.current.get(currentLayerKeyRef.current);
          if (entry) {
            entry.scrollTop = event.currentTarget.scrollTop;
          }
        }}
      >
        {tab === "flow" ? (
          <Suspense
            fallback={
              <div className="inspector-loading">
                <LoaderCircle className="h-4 w-4 animate-spin" />
                正在加载编排视图…
              </div>
            }
          >
            <FlowView
              key={topic.name}
              topics={topics}
              selectedTopic={topic.name}
              highlightedTopic={highlightedTopic}
              overviewGeneratedAt={familySignature}
              onSelect={drillTo}
            />
          </Suspense>
        ) : loading && !detail ? (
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
            key={topic.name}
            topic={topic}
            rounds={detail?.rounds || []}
            turns={detail?.turns || []}
            latestEvents={latestEvents}
            familyProgress={familyProgress}
            parentTopic={parentTopic}
            onDrill={drillTo}
            onRequestKill={(pid, command) => setPending({ type: "kill", pid, command })}
          />
        ) : tab === "transcript" ? (
          <div className="space-y-3">
            {detail?.turns.length ? (
              <TranscriptTab key={topic.name} turns={detail.turns} />
            ) : (
              <EmptyState title="暂无 transcript" description="查询 transcript.md 后仍未发现轮次。" />
            )}
            {paneRole !== "drilled" &&
            (detail?.boardEntries?.length || detail?.boardTasks?.length) ? (
              <BoardSection
                entries={detail.boardEntries ?? []}
                tasks={detail.boardTasks ?? []}
              />
            ) : null}
          </div>
        ) : tab === "plan" ? (
          detail?.plan?.nodes.length || detail?.plan?.raw ? (
            <PlanTab key={topic.name} plan={detail.plan} />
          ) : (
            <EmptyState title="暂无编排计划" description="topic 目录下没有 plan.md 或可解析节点。" />
          )
        ) : (
          <BranchesTab
            topic={topic}
            branches={branches}
            onDrill={drillTo}
          />
        )}
      </div>

      <InspectorComposer
        topic={topic}
        branches={branches}
        onSwitchToLive={() => {
          manualTab.current = true;
          setTab("live");
        }}
        onCompleted={() => {
          reload();
          onRefresh();
        }}
      />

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
      {closeActions.dialog && (
        <ConfirmDialog
          open
          title={closeActions.dialog.title}
          description={closeActions.dialog.description}
          detail={closeActions.dialog.detail}
          confirmLabel={closeActions.dialog.confirmLabel}
          danger
          busy={closeActions.busy}
          onCancel={closeActions.cancel}
          onConfirm={closeActions.confirm}
        />
      )}
    </aside>
  );
}

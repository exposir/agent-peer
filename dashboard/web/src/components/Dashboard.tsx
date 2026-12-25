// [INPUT]: 依赖 react-resizable-panels、motion/react、../hooks/use-overview-stream 及 TopBar/BoardView/TreeView/CanvasView/InspectorDock
// [OUTPUT]: 导出 Dashboard 顶层工作台壳层（连接增量 SSE、同步 URL 深链、自动预取 AI 摘要、键盘快捷键与双栏伸缩布局）
// [POS]: dashboard/web/src/components 的应用根视图协调器，编排三主视图切换与右侧飞书式详情抽屉联动
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Panel,
  PanelGroup,
  PanelResizeHandle,
  type ImperativePanelHandle,
} from "react-resizable-panels";
import { motion } from "motion/react";
import { AlertCircle, ChevronDown, ChevronUp } from "lucide-react";

import { useLatestEvents } from "../hooks/use-latest-events";
import { useOverviewStream } from "../hooks/use-overview-stream";
import { ensureTopicSummaries } from "../lib/api";
import { buildBoardColumns } from "../lib/board";
import { buildCanvasGraph } from "../lib/canvas-layout";
import { buildStackUrl, getDeepLinkedStack } from "../lib/deep-link";
import { getAgentOptions, getRepoOptions } from "../lib/filters";
import { buildTopicTree, filterTopicTree, type TopicTreeNode } from "../lib/tree";
import { useDashboardStore } from "../store/use-dashboard-store";
import { BoardView } from "./BoardView";
import { InspectorDock } from "./InspectorDock";
import { ToastViewport } from "./ToastViewport";
import { TopBar } from "./TopBar";

const GcDialog = lazy(() =>
  import("./GcDialog").then((module) => ({ default: module.GcDialog })),
);

const TreeView = lazy(() =>
  import("./TreeView").then((module) => ({ default: module.TreeView })),
);

const CanvasView = lazy(() =>
  import("./CanvasView").then((module) => ({ default: module.CanvasView })),
);

function syncBrowserUrl(stack: string[], mode: "push" | "replace") {
  const nextUrl = buildStackUrl(stack, window.location.pathname);
  const currentUrl = `${window.location.pathname}${window.location.search}`;
  if (mode === "push" && nextUrl !== currentUrl) {
    window.history.pushState({ topicStack: stack }, "", nextUrl);
  } else {
    window.history.replaceState({ topicStack: stack }, "", nextUrl);
  }
}

function flattenTreeNames(nodes: TopicTreeNode[], out: string[] = []): string[] {
  for (const node of nodes) {
    out.push(node.name);
    if (node.children.length > 0) flattenTreeNames(node.children, out);
  }
  return out;
}

export function Dashboard() {
  const [gcOpen, setGcOpen] = useState(false);
  const [inspectorWide, setInspectorWide] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const inspectorRef = useRef<ImperativePanelHandle>(null);
  const initialInspectorStateApplied = useRef(false);
  const deepLinkApplied = useRef(false);
  const summaryRequestedRef = useRef<Set<string>>(new Set());
  const { overview, connection, error, refresh } = useOverviewStream();
  const topics = overview?.topics || [];
  const latestEvents = useLatestEvents(topics);
  const view = useDashboardStore((state) => state.view);
  const canvasMode = useDashboardStore((state) => state.canvasMode);
  const boardScope = useDashboardStore((state) => state.boardScope);
  const theme = useDashboardStore((state) => state.theme);
  const filters = useDashboardStore((state) => state.filters);
  const columnOrder = useDashboardStore((state) => state.columnOrder);
  const pinnedTopicNames = useDashboardStore((state) => state.pinnedTopicNames);
  const manualOrders = useDashboardStore((state) => state.manualOrders);
  const inspectorOpen = useDashboardStore((state) => state.inspectorOpen);
  const topicStack = useDashboardStore((state) => state.topicStack);
  const navHistory = useDashboardStore((state) => state.navHistory);
  const navIndex = useDashboardStore((state) => state.navIndex);
  const navTransition = useDashboardStore((state) => state.navTransition);
  const setSelectedTopic = useDashboardStore((state) => state.setSelectedTopic);
  const setTopicStack = useDashboardStore((state) => state.setTopicStack);
  const pushTopic = useDashboardStore((state) => state.pushTopic);
  const popTopic = useDashboardStore((state) => state.popTopic);
  const jumpToStackDepth = useDashboardStore((state) => state.jumpToStackDepth);
  const goBack = useDashboardStore((state) => state.goBack);
  const goForward = useDashboardStore((state) => state.goForward);
  const jumpToHistoryIndex = useDashboardStore(
    (state) => state.jumpToHistoryIndex,
  );
  const restoreStackFromBrowser = useDashboardStore(
    (state) => state.restoreStackFromBrowser,
  );
  const pruneMissingTopics = useDashboardStore(
    (state) => state.pruneMissingTopics,
  );
  const setInspectorOpen = useDashboardStore((state) => state.setInspectorOpen);
  const setFilter = useDashboardStore((state) => state.setFilter);

  const canGoBack = navIndex > 0;
  const canGoForward = navIndex >= 0 && navIndex < navHistory.length - 1;

  // Compute the current visible topic sequence so the floating ▲ / ▼ pill
  // steps smoothly through adjacent cards just like Feishu Project's detailPageUpDown.
  const boardColumns = useMemo(() => {
    if (view !== "board") return null;
    return buildBoardColumns(topics, filters, {
      pinnedTopicNames,
      manualOrders,
      columnOrder,
      boardScope,
    });
  }, [boardScope, columnOrder, filters, manualOrders, pinnedTopicNames, topics, view]);

  const visibleTopicNames = useMemo(() => {
    if (view === "canvas") {
      const graph = buildCanvasGraph(topics, filters, {
        mode: canvasMode,
        boardScope,
        scopes: overview?.scopes,
        recentLimit: 12,
      });
      const seen = new Set<string>();
      const out: string[] = [];
      for (const node of graph.nodes) {
        if (node.kind === "board" || node.kind === "host") continue;
        const name = node.topic?.name;
        if (!name || seen.has(name)) continue;
        seen.add(name);
        out.push(name);
      }
      return out;
    }
    if (view === "tree") {
      const roots = buildTopicTree(topics);
      const scoped =
        boardScope === "orchestrated"
          ? roots.filter((node) => node.children.length > 0)
          : roots;
      return flattenTreeNames(filterTopicTree(scoped, filters));
    }
    const cols = boardColumns || [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const col of cols) {
      for (const topic of col.topics) {
        if (seen.has(topic.name)) continue;
        seen.add(topic.name);
        out.push(topic.name);
      }
    }
    return out;
  }, [boardColumns, boardScope, canvasMode, filters, overview?.scopes, topics, view]);

  const currentRootTopic = topicStack[0] ?? null;
  const currentListIndex = currentRootTopic
    ? visibleTopicNames.indexOf(currentRootTopic)
    : -1;
  const prevListTopic =
    currentListIndex > 0 ? visibleTopicNames[currentListIndex - 1] : null;
  const nextListTopic =
    currentListIndex >= 0 && currentListIndex < visibleTopicNames.length - 1
      ? visibleTopicNames[currentListIndex + 1]
      : null;

  const selectTopic = useCallback(
    (name: string, expandInspector = true, replaceHistory = false) => {
      setSelectedTopic(name, { replaceHistory });
      const nextStack = useDashboardStore.getState().topicStack;
      syncBrowserUrl(nextStack, replaceHistory ? "replace" : "push");
      if (expandInspector) {
        inspectorRef.current?.expand();
      }
    },
    [setSelectedTopic],
  );

  const selectChildTopic = useCallback(
    (rootName: string, childName: string, fullPath?: string[]) => {
      const targetPath =
        Array.isArray(fullPath) && fullPath.length >= 2
          ? fullPath
          : [rootName, childName];
      const currentStack = useDashboardStore.getState().topicStack;
      if (targetPath.length === 2 && currentStack[0] === rootName) {
        pushTopic(childName, 0);
      } else {
        setTopicStack(targetPath);
      }
      const nextStack = useDashboardStore.getState().topicStack;
      syncBrowserUrl(nextStack, "push");
      inspectorRef.current?.expand();
    },
    [pushTopic, setTopicStack],
  );

  const handlePushTopic = useCallback(
    (name: string, fromDepth: number) => {
      pushTopic(name, fromDepth);
      const nextStack = useDashboardStore.getState().topicStack;
      syncBrowserUrl(nextStack, "push");
      inspectorRef.current?.expand();
    },
    [pushTopic],
  );

  const handlePopTopic = useCallback(() => {
    popTopic();
    const nextStack = useDashboardStore.getState().topicStack;
    syncBrowserUrl(nextStack, "push");
  }, [popTopic]);

  const handleJumpDepth = useCallback(
    (depth: number) => {
      jumpToStackDepth(depth);
      const nextStack = useDashboardStore.getState().topicStack;
      syncBrowserUrl(nextStack, "push");
    },
    [jumpToStackDepth],
  );

  const handleGoBack = useCallback(() => {
    const target = goBack();
    if (!target) return;
    syncBrowserUrl(target, "replace");
    inspectorRef.current?.expand();
  }, [goBack]);

  const handleGoForward = useCallback(() => {
    const target = goForward();
    if (!target) return;
    syncBrowserUrl(target, "replace");
    inspectorRef.current?.expand();
  }, [goForward]);

  const handleJumpHistory = useCallback(
    (index: number) => {
      const target = jumpToHistoryIndex(index);
      if (!target) return;
      syncBrowserUrl(target, "replace");
      inspectorRef.current?.expand();
    },
    [jumpToHistoryIndex],
  );

  const toggleInspector = useCallback(() => {
    if (useDashboardStore.getState().inspectorOpen) {
      inspectorRef.current?.collapse();
    } else {
      inspectorRef.current?.expand();
    }
  }, []);

  const toggleInspectorWide = useCallback(() => {
    const next = !inspectorWide;
    setInspectorWide(next);
    inspectorRef.current?.expand();
    inspectorRef.current?.resize(next ? 74 : 48);
  }, [inspectorWide]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    if (!overview || deepLinkApplied.current) return;
    deepLinkApplied.current = true;
    const topicSet = new Set(topics.map((topic) => topic.name));
    const linkedStack = getDeepLinkedStack(
      window.location.search,
      window.location.hash,
    ).filter((name) => topicSet.has(name));
    if (linkedStack.length > 0) {
      setTopicStack(linkedStack, { replaceHistory: true });
      syncBrowserUrl(linkedStack, "replace");
      return;
    }
    if (useDashboardStore.getState().topicStack.length === 0) {
      const preferredFromBoard =
        boardColumns
          ?.find((col) => col.id === "attention")
          ?.topics[0] ||
        boardColumns
          ?.find((col) => col.id === "running")
          ?.topics[0] ||
        boardColumns
          ?.find((col) => col.id === "unmerged")
          ?.topics[0] ||
        boardColumns
          ?.find((col) => col.id === "done")
          ?.topics[0];
      const preferred =
        preferredFromBoard ||
        topics.find(
          (topic) =>
            topic.status === "deadlock" || topic.status === "stalled",
        ) ||
        topics.find((topic) => topic.status === "running") ||
        topics[0];
      if (preferred) selectTopic(preferred.name, false, true);
    }
  }, [boardColumns, overview, selectTopic, setTopicStack, topics]);

  useEffect(() => {
    if (!overview || topics.length === 0) return;
    const byName = new Map(topics.map((topic) => [topic.name, topic]));
    const visibleChildren: string[] = [];
    if (boardColumns && boardScope !== "all") {
      const rollups = boardColumns[0]?.rollups;
      if (rollups) {
        for (const rootName of visibleTopicNames.slice(0, 8)) {
          const family = rollups.get(rootName);
          if (!family || family.descendants.length === 0) continue;
          for (const child of family.descendants.slice(0, 6)) {
            visibleChildren.push(child.name);
          }
        }
      }
    }
    const priorityNames = [
      ...topicStack,
      ...visibleTopicNames.slice(0, 24),
      ...visibleChildren,
    ];
    const staleEntries: Array<{ name: string; reqKey: string }> = [];
    const seen = new Set<string>();
    for (const name of priorityNames) {
      if (seen.has(name)) continue;
      seen.add(name);
      const topic = byName.get(name);
      if (!topic || !topic.summaryStale) continue;
      const reqKey = `${name}:${topic.summaryFingerprint || topic.updatedAt || ""}`;
      if (summaryRequestedRef.current.has(reqKey)) continue;
      staleEntries.push({ name, reqKey });
      if (staleEntries.length >= 16) break;
    }
    if (staleEntries.length === 0) return;
    const timer = window.setTimeout(() => {
      const toSend: string[] = [];
      for (const entry of staleEntries) {
        if (summaryRequestedRef.current.has(entry.reqKey)) continue;
        summaryRequestedRef.current.add(entry.reqKey);
        toSend.push(entry.name);
      }
      if (toSend.length === 0) return;
      void ensureTopicSummaries(toSend).catch(() => {
        // Silent degradation: Layer 0 heuristic summary remains visible
      });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [boardColumns, boardScope, overview, topicStack, topics, visibleTopicNames]);

  useEffect(() => {
    if (!overview || topicStack.length === 0) return;
    pruneMissingTopics(new Set(topics.map((topic) => topic.name)));
  }, [overview, pruneMissingTopics, topicStack.length, topics]);

  useEffect(() => {
    const onPopState = (event: PopStateEvent) => {
      const fromState = Array.isArray(event.state?.topicStack)
        ? (event.state.topicStack as string[])
        : null;
      const next =
        fromState && fromState.length > 0
          ? fromState
          : getDeepLinkedStack(window.location.search, window.location.hash);
      restoreStackFromBrowser(next);
      if (next.length > 0) {
        inspectorRef.current?.expand();
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [restoreStackFromBrowser]);

  useEffect(() => {
    const bridge = window.peerDashboard || window.peerDesktop;
    bridge?.onSelectTopic?.((name) => selectTopic(name));
    bridge?.onRefreshOverview?.(() => void refresh({ force: true }));
  }, [refresh, selectTopic]);

  useEffect(() => {
    if (initialInspectorStateApplied.current) return;
    initialInspectorStateApplied.current = true;
    if (useDashboardStore.getState().inspectorOpen) {
      inspectorRef.current?.expand();
    } else {
      inspectorRef.current?.collapse();
    }
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      const editing =
        target?.closest("input, textarea, select, [contenteditable='true']") ||
        false;
      if (
        (event.metaKey || event.ctrlKey) &&
        event.key.toLowerCase() === "k"
      ) {
        event.preventDefault();
        searchInputRef.current?.focus();
        return;
      }
      if (
        ((event.metaKey || event.ctrlKey) && event.key === "[") ||
        (event.altKey && event.key === "ArrowLeft")
      ) {
        if (!editing) {
          event.preventDefault();
          const st = useDashboardStore.getState();
          if (st.navIndex > 0) {
            handleGoBack();
          } else if (st.topicStack.length > 1) {
            handlePopTopic();
          }
          return;
        }
      }
      if (
        ((event.metaKey || event.ctrlKey) && event.key === "]") ||
        (event.altKey && event.key === "ArrowRight")
      ) {
        if (!editing) {
          event.preventDefault();
          handleGoForward();
          return;
        }
      }
      if (event.key === "/" && !editing && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        searchInputRef.current?.focus();
        return;
      }
      if (event.key === "Escape") {
        if (filters.query) {
          setFilter({ query: "" });
        } else if (gcOpen) {
          setGcOpen(false);
        } else if (useDashboardStore.getState().topicStack.length > 1) {
          const st = useDashboardStore.getState();
          const prevEntry =
            st.navIndex > 0 ? st.navHistory[st.navIndex - 1] : null;
          const popped = st.topicStack.slice(0, -1);
          if (
            prevEntry &&
            prevEntry.length === popped.length &&
            prevEntry.every((item, idx) => item === popped[idx])
          ) {
            handleGoBack();
          } else {
            handlePopTopic();
          }
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    filters.query,
    gcOpen,
    handleGoBack,
    handleGoForward,
    handlePopTopic,
    setFilter,
  ]);

  return (
    <div
      className="dashboard-shell"
      data-peer-shell
      data-overview-loaded={overview ? "true" : "false"}
      data-topic-count={topics.length}
    >
      <TopBar
        overview={overview}
        connection={connection}
        agentOptions={getAgentOptions(topics)}
        repoOptions={getRepoOptions(topics)}
        onGc={() => setGcOpen(true)}
        onToggleInspector={toggleInspector}
        searchInputRef={searchInputRef}
      />

      {error && (
        <div className="app-error-banner">
          <AlertCircle className="h-3.5 w-3.5" />
          实时数据暂时不可用：{error}
        </div>
      )}

      <motion.div
        initial={{ opacity: 0, y: 4 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
        className="workspace-panels"
      >
        <PanelGroup
          direction="horizontal"
          autoSaveId="peer-dashboard:drawer-router-layout"
        >
          <Panel minSize={24} defaultSize={52} className="main-panel">
            {view === "board" ? (
              <BoardView
                topics={topics}
                scopes={overview?.scopes}
                latestEvents={latestEvents}
                onSelect={selectTopic}
                onSelectChild={selectChildTopic}
                onRefresh={() => void refresh({ force: true })}
              />
            ) : view === "canvas" ? (
              <Suspense fallback={null}>
                <CanvasView
                  topics={topics}
                  scopes={overview?.scopes}
                  latestEvents={latestEvents}
                  onSelect={selectTopic}
                  onSelectChild={selectChildTopic}
                />
              </Suspense>
            ) : (
              <Suspense fallback={null}>
                <TreeView topics={topics} onSelect={selectTopic} />
              </Suspense>
            )}

            {inspectorOpen && visibleTopicNames.length > 1 ? (
              <div
                className="drawer-page-updown"
                role="group"
                aria-label="切换相邻话题"
                data-drawer-page-updown
              >
                <button
                  type="button"
                  className="drawer-page-step"
                  disabled={!prevListTopic}
                  aria-label="上一话题"
                  title={prevListTopic ? `上一话题：${prevListTopic}` : "已是第一个话题"}
                  data-drawer-stepper="prev"
                  onClick={() => prevListTopic && selectTopic(prevListTopic)}
                >
                  <ChevronUp className="h-3.5 w-3.5" />
                </button>
                <span className="drawer-page-divider" aria-hidden="true" />
                <button
                  type="button"
                  className="drawer-page-step"
                  disabled={!nextListTopic}
                  aria-label="下一话题"
                  title={nextListTopic ? `下一话题：${nextListTopic}` : "已是最后一个话题"}
                  data-drawer-stepper="next"
                  onClick={() => nextListTopic && selectTopic(nextListTopic)}
                >
                  <ChevronDown className="h-3.5 w-3.5" />
                </button>
              </div>
            ) : null}
          </Panel>
          <PanelResizeHandle className="resize-handle" />
          <Panel
            ref={inspectorRef}
            collapsible
            collapsedSize={0}
            minSize={28}
            maxSize={78}
            defaultSize={48}
            onCollapse={() => setInspectorOpen(false)}
            onExpand={() => setInspectorOpen(true)}
            className="inspector-panel"
          >
            <InspectorDock
              topics={topics}
              scopes={overview?.scopes}
              latestEvents={latestEvents}
              topicStack={topicStack}
              navHistory={navHistory}
              navIndex={navIndex}
              navTransition={navTransition}
              overviewGeneratedAt={overview?.generatedAt}
              wide={inspectorWide}
              canGoBack={canGoBack}
              canGoForward={canGoForward}
              onToggleWide={toggleInspectorWide}
              onSelectRoot={selectTopic}
              onPushTopic={handlePushTopic}
              onPopTopic={handlePopTopic}
              onJumpDepth={handleJumpDepth}
              onGoBack={handleGoBack}
              onGoForward={handleGoForward}
              onJumpHistory={handleJumpHistory}
              onRefresh={() => void refresh({ force: true })}
              onCollapse={toggleInspector}
            />
          </Panel>
        </PanelGroup>
      </motion.div>

      {gcOpen ? (
        <Suspense fallback={null}>
          <GcDialog
            open={gcOpen}
            onClose={() => setGcOpen(false)}
            onExecuted={() => void refresh({ force: true })}
          />
        </Suspense>
      ) : null}
      <ToastViewport />
    </div>
  );
}

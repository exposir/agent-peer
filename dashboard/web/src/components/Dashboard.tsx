import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import {
  Panel,
  PanelGroup,
  PanelResizeHandle,
  type ImperativePanelHandle,
} from "react-resizable-panels";
import { motion } from "motion/react";
import { AlertCircle } from "lucide-react";

import { useLatestEvents } from "../hooks/use-latest-events";
import { useOverviewStream } from "../hooks/use-overview-stream";
import { buildStackUrl, getDeepLinkedStack } from "../lib/deep-link";
import { getAgentOptions, getRepoOptions } from "../lib/filters";
import { useDashboardStore } from "../store/use-dashboard-store";
import { BoardView } from "./BoardView";
import { InspectorDock } from "./InspectorDock";
import { ToastViewport } from "./ToastViewport";
import { TopBar } from "./TopBar";
import { TreeView } from "./TreeView";

const GcDialog = lazy(() =>
  import("./GcDialog").then((module) => ({ default: module.GcDialog })),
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

export function Dashboard() {
  const [gcOpen, setGcOpen] = useState(false);
  const [inspectorWide, setInspectorWide] = useState(false);
  const autoWidenedRef = useRef(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const inspectorRef = useRef<ImperativePanelHandle>(null);
  const initialInspectorStateApplied = useRef(false);
  const deepLinkApplied = useRef(false);
  const { overview, connection, error, refresh } = useOverviewStream();
  const topics = overview?.topics || [];
  const latestEvents = useLatestEvents(topics);
  const view = useDashboardStore((state) => state.view);
  const theme = useDashboardStore((state) => state.theme);
  const filters = useDashboardStore((state) => state.filters);
  const topicStack = useDashboardStore((state) => state.topicStack);
  const navIndex = useDashboardStore((state) => state.navIndex);
  const navHistoryLength = useDashboardStore((state) => state.navHistory.length);
  const setSelectedTopic = useDashboardStore((state) => state.setSelectedTopic);
  const setTopicStack = useDashboardStore((state) => state.setTopicStack);
  const pushTopic = useDashboardStore((state) => state.pushTopic);
  const popTopic = useDashboardStore((state) => state.popTopic);
  const jumpToStackDepth = useDashboardStore((state) => state.jumpToStackDepth);
  const goBack = useDashboardStore((state) => state.goBack);
  const goForward = useDashboardStore((state) => state.goForward);
  const restoreStackFromBrowser = useDashboardStore(
    (state) => state.restoreStackFromBrowser,
  );
  const pruneMissingTopics = useDashboardStore(
    (state) => state.pruneMissingTopics,
  );
  const setInspectorOpen = useDashboardStore((state) => state.setInspectorOpen);
  const setFilter = useDashboardStore((state) => state.setFilter);

  const canGoBack = navIndex > 0;
  const canGoForward = navIndex >= 0 && navIndex < navHistoryLength - 1;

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

  const toggleInspector = useCallback(() => {
    if (useDashboardStore.getState().inspectorOpen) {
      inspectorRef.current?.collapse();
    } else {
      inspectorRef.current?.expand();
    }
  }, []);

  const toggleInspectorWide = useCallback(() => {
    autoWidenedRef.current = false;
    setInspectorWide((current) => {
      const next = !current;
      inspectorRef.current?.expand();
      inspectorRef.current?.resize(next ? 64 : 30);
      return next;
    });
  }, []);

  // Auto-widen Inspector dock when stacking 2 panes side-by-side; restore when back to 1 pane
  useEffect(() => {
    if (topicStack.length >= 2) {
      if (!inspectorWide) {
        autoWidenedRef.current = true;
        inspectorRef.current?.expand();
        inspectorRef.current?.resize(68);
      }
    } else if (autoWidenedRef.current && !inspectorWide) {
      autoWidenedRef.current = false;
      inspectorRef.current?.resize(30);
    }
  }, [inspectorWide, topicStack.length]);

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
      const preferred =
        topics.find(
          (topic) =>
            topic.status === "deadlock" || topic.status === "stalled",
        ) ||
        topics.find((topic) => topic.status === "running") ||
        topics[0];
      if (preferred) selectTopic(preferred.name, false, true);
    }
  }, [overview, selectTopic, setTopicStack, topics]);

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
    bridge?.onRefreshOverview?.(() => void refresh());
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
          handleGoBack();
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
          handlePopTopic();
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
          autoSaveId="peer-dashboard:inspector-layout"
        >
          <Panel minSize={24} defaultSize={70} className="main-panel">
            {view === "board" ? (
              <BoardView
                topics={topics}
                latestEvents={latestEvents}
                onSelect={selectTopic}
                onRefresh={() => void refresh()}
              />
            ) : (
              <TreeView topics={topics} onSelect={selectTopic} />
            )}
          </Panel>
          <PanelResizeHandle className="resize-handle" />
          <Panel
            ref={inspectorRef}
            collapsible
            collapsedSize={0}
            minSize={24}
            maxSize={76}
            defaultSize={30}
            onCollapse={() => setInspectorOpen(false)}
            onExpand={() => setInspectorOpen(true)}
            className="inspector-panel"
          >
            <InspectorDock
              topics={topics}
              topicStack={topicStack}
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
              onRefresh={() => void refresh()}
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
            onExecuted={() => void refresh()}
          />
        </Suspense>
      ) : null}
      <ToastViewport />
    </div>
  );
}

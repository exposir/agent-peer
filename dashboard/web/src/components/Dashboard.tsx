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
import { buildTopicUrl, getDeepLinkedTopic } from "../lib/deep-link";
import { getAgentOptions, getRepoOptions } from "../lib/filters";
import { useDashboardStore } from "../store/use-dashboard-store";
import { BoardView } from "./BoardView";
import { Inspector } from "./Inspector";
import { ToastViewport } from "./ToastViewport";
import { TopBar } from "./TopBar";
import { TreeView } from "./TreeView";

const GcDialog = lazy(() =>
  import("./GcDialog").then((module) => ({ default: module.GcDialog })),
);

export function Dashboard() {
  const [gcOpen, setGcOpen] = useState(false);
  const [inspectorWide, setInspectorWide] = useState(false);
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
  const selectedTopic = useDashboardStore((state) => state.selectedTopic);
  const setSelectedTopic = useDashboardStore((state) => state.setSelectedTopic);
  const setInspectorOpen = useDashboardStore((state) => state.setInspectorOpen);
  const setFilter = useDashboardStore((state) => state.setFilter);

  const selectTopic = useCallback(
    (name: string, expandInspector = true) => {
      setSelectedTopic(name);
      window.history.replaceState(
        null,
        "",
        buildTopicUrl(name, window.location.pathname),
      );
      if (expandInspector) {
        inspectorRef.current?.expand();
      }
    },
    [setSelectedTopic],
  );

  const toggleInspector = useCallback(() => {
    if (useDashboardStore.getState().inspectorOpen) {
      inspectorRef.current?.collapse();
    } else {
      inspectorRef.current?.expand();
    }
  }, []);

  const toggleInspectorWide = useCallback(() => {
    setInspectorWide((current) => {
      const next = !current;
      inspectorRef.current?.expand();
      inspectorRef.current?.resize(next ? 64 : 30);
      return next;
    });
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    if (!overview || deepLinkApplied.current) return;
    deepLinkApplied.current = true;
    const linked = getDeepLinkedTopic(window.location.search, window.location.hash);
    if (linked && topics.some((topic) => topic.name === linked)) {
      selectTopic(linked, false);
      return;
    }
    if (!selectedTopic) {
      const preferred =
        topics.find(
          (topic) =>
            topic.status === "deadlock" || topic.status === "stalled",
        ) ||
        topics.find((topic) => topic.status === "running") ||
        topics[0];
      if (preferred) selectTopic(preferred.name, false);
    }
  }, [overview, selectTopic, selectedTopic, topics]);

  useEffect(() => {
    if (
      overview &&
      selectedTopic &&
      !topics.some((topic) => topic.name === selectedTopic)
    ) {
      setSelectedTopic(null);
    }
  }, [overview, selectedTopic, setSelectedTopic, topics]);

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
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [filters.query, gcOpen, setFilter]);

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
          <Panel minSize={28} defaultSize={70} className="main-panel">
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
            maxSize={72}
            defaultSize={30}
            onCollapse={() => setInspectorOpen(false)}
            onExpand={() => setInspectorOpen(true)}
            className="inspector-panel"
          >
            <Inspector
              topics={topics}
              selectedTopic={selectedTopic}
              overviewGeneratedAt={overview?.generatedAt}
              wide={inspectorWide}
              onToggleWide={toggleInspectorWide}
              onSelect={selectTopic}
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

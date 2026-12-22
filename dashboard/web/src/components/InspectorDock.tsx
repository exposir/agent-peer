import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, ChevronRight, Layers } from "lucide-react";

import { cn } from "../lib/utils";
import type { TopicSummary } from "../types";
import { Inspector } from "./Inspector";
import { IconButton } from "./ui/primitives";

function shortCrumbLabel(name: string, parentName?: string | null) {
  if (parentName) {
    const prefix = `${parentName}.`;
    if (name.startsWith(prefix) && name.length > prefix.length) {
      return name.slice(prefix.length);
    }
  }
  const dot = name.indexOf(".");
  if (dot > 0 && dot < name.length - 1) {
    return name.slice(dot + 1);
  }
  return name;
}

export interface InspectorDockProps {
  topics: TopicSummary[];
  topicStack: string[];
  overviewGeneratedAt?: string | null;
  wide: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  onToggleWide: () => void;
  onSelectRoot: (name: string) => void;
  onPushTopic: (name: string, fromDepth: number) => void;
  onPopTopic: () => void;
  onJumpDepth: (depth: number) => void;
  onGoBack: () => void;
  onGoForward: () => void;
  onRefresh: () => void;
  onCollapse: () => void;
}

export function InspectorDock({
  topics,
  topicStack,
  overviewGeneratedAt,
  wide,
  canGoBack,
  canGoForward,
  onToggleWide,
  onSelectRoot,
  onPushTopic,
  onPopTopic,
  onJumpDepth,
  onGoBack,
  onGoForward,
  onRefresh,
  onCollapse,
}: InspectorDockProps) {
  const depth = topicStack.length;
  const showNavBar = depth > 1 || canGoBack || canGoForward;
  const isSplit = depth >= 2;
  const parentIndex = depth - 2;
  const activeIndex = depth - 1;
  const breadcrumbsRef = useRef<HTMLElement | null>(null);
  const [drillNonce, setDrillNonce] = useState(0);

  function pushAndFocus(name: string, fromDepth: number) {
    setDrillNonce((value) => value + 1);
    onPushTopic(name, fromDepth);
  }

  useEffect(() => {
    const el = breadcrumbsRef.current;
    if (el) {
      el.scrollLeft = el.scrollWidth;
    }
  }, [topicStack]);

  return (
    <div
      className={cn("inspector-dock", isSplit && "is-split")}
      data-inspector-dock
      data-stack-depth={depth}
    >
      {showNavBar ? (
        <div className="inspector-nav-bar" data-inspector-nav>
          <div className="inspector-nav-buttons">
            <IconButton
              label="后退 (⌘[)"
              size="xs"
              variant="ghost"
              disabled={!canGoBack}
              data-nav-action="back"
              onClick={onGoBack}
            >
              <ArrowLeft className="h-3.5 w-3.5" />
            </IconButton>
            <IconButton
              label="前进 (⌘])"
              size="xs"
              variant="ghost"
              disabled={!canGoForward}
              data-nav-action="forward"
              onClick={onGoForward}
            >
              <ArrowRight className="h-3.5 w-3.5" />
            </IconButton>
          </div>

          <nav
            ref={breadcrumbsRef}
            className="inspector-breadcrumbs scroll-stable"
            aria-label="话题路由面包屑"
            data-inspector-breadcrumbs
          >
            {topicStack.map((name, index) => {
              const isLast = index === topicStack.length - 1;
              const prev = index > 0 ? topicStack[index - 1] : null;
              const label = shortCrumbLabel(name, prev);
              return (
                <span key={`${index}:${name}`} className="inspector-crumb-item">
                  {index > 0 ? (
                    <ChevronRight className="h-3 w-3 shrink-0 text-[var(--subtle-foreground)]" />
                  ) : null}
                  <button
                    type="button"
                    className={cn("inspector-crumb font-mono", isLast && "is-current")}
                    title={name}
                    aria-current={isLast ? "page" : undefined}
                    data-breadcrumb-index={index}
                    data-breadcrumb-topic={name}
                    onClick={() => onJumpDepth(index)}
                  >
                    {label}
                  </button>
                </span>
              );
            })}
          </nav>

          {depth > 1 ? (
            <span
              className="inspector-depth-pill font-mono tabular"
              title={`当前路由栈共 ${depth} 层`}
            >
              <Layers className="h-3 w-3" />
              {depth} 层
            </span>
          ) : null}
        </div>
      ) : null}

      <div className={cn("inspector-stack", isSplit && "is-split")}>
        <div
          className={cn("inspector-pane", isSplit ? "is-parent" : "is-single")}
          data-inspector-pane={isSplit ? "parent" : "single"}
          data-pane-depth={isSplit ? parentIndex : 0}
        >
          <Inspector
            topics={topics}
            selectedTopic={isSplit ? topicStack[parentIndex] : (topicStack[0] ?? null)}
            highlightedTopic={isSplit ? topicStack[activeIndex] : null}
            paneDepth={isSplit ? parentIndex : 0}
            paneRole="primary"
            overviewGeneratedAt={overviewGeneratedAt}
            wide={wide}
            onToggleWide={onToggleWide}
            onSelect={
              isSplit
                ? (name) => pushAndFocus(name, parentIndex)
                : onSelectRoot
            }
            onDrill={(name) => pushAndFocus(name, isSplit ? parentIndex : 0)}
            onRefresh={onRefresh}
            onCollapse={onCollapse}
          />
        </div>
        {isSplit ? (
          <div
            className="inspector-pane is-drilled"
            data-inspector-pane="child"
            data-pane-depth={activeIndex}
            data-drill-nonce={drillNonce}
          >
            <Inspector
              topics={topics}
              selectedTopic={topicStack[activeIndex]}
              parentPaneTopic={topicStack[parentIndex]}
              paneDepth={activeIndex}
              drillNonce={drillNonce}
              paneRole="drilled"
              overviewGeneratedAt={overviewGeneratedAt}
              onSelect={(name) => pushAndFocus(name, activeIndex)}
              onDrill={(name) => pushAndFocus(name, activeIndex)}
              onRefresh={onRefresh}
              onCollapse={onPopTopic}
              closeLabel="关闭子面板"
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}

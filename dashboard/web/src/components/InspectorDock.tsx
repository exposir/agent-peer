// [INPUT]: 依赖 lucide-react、../lib/format、../store/use-dashboard-store 路由动作与 ./Inspector
// [OUTPUT]: 导出 InspectorDock 单抽屉路由容器（渲染左侧悬浮前后步进胶囊、悬停历史层级浮层与单实例 Inspector 面板）
// [POS]: dashboard/web/src/components 的飞书式无极钻取路由外壳，在不挤压主舞台宽度的前提下承载任意深度子话题跳转
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";

import { statusTone, topicStatusTone } from "../lib/format";
import type { LatestEventMap } from "../hooks/use-latest-events";
import { cn } from "../lib/utils";
import type { NavTransition } from "../store/use-dashboard-store";
import type { ScopeState, TopicSummary } from "../types";
import { Inspector } from "./Inspector";

function shortTopicLabel(name: string, parentName?: string | null) {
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

function stacksEqual(left: string[] | undefined, right: string[]) {
  if (!left || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

interface StackMenuItem {
  key: string;
  topicName: string;
  label: string;
  badge: string;
  tone: ReturnType<typeof statusTone>;
  onSelect: () => void;
}

export interface InspectorDockProps {
  topics: TopicSummary[];
  scopes?: ScopeState[];
  latestEvents?: LatestEventMap;
  topicStack: string[];
  navHistory: string[][];
  navIndex: number;
  navTransition: NavTransition;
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
  onJumpHistory: (index: number) => void;
  onRefresh: () => void;
  onCollapse: () => void;
}

export function InspectorDock({
  topics,
  scopes,
  latestEvents,
  topicStack,
  navHistory,
  navIndex,
  navTransition,
  overviewGeneratedAt,
  wide,
  canGoBack,
  canGoForward,
  onToggleWide,
  onPushTopic,
  onPopTopic,
  onJumpDepth,
  onGoBack,
  onGoForward,
  onJumpHistory,
  onRefresh,
  onCollapse,
}: InspectorDockProps) {
  const depth = topicStack.length;
  const activeIndex = Math.max(0, depth - 1);
  const activeTopic = depth > 0 ? topicStack[activeIndex] : null;
  const parentPaneTopic = depth >= 2 ? topicStack[depth - 2] : null;
  const canStepBack = depth > 1 || canGoBack;
  const showRouteNav = canStepBack || canGoForward;

  const [openMenu, setOpenMenu] = useState<"back" | "forward" | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setOpenMenu(null);
  }, [navTransition.seq, activeTopic]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
      }
    };
  }, []);

  const topicMap = useMemo(
    () => new Map(topics.map((topic) => [topic.name, topic])),
    [topics],
  );

  function openHoverMenu(menu: "back" | "forward") {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setOpenMenu(menu);
  }

  function scheduleCloseMenu() {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
    }
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setOpenMenu(null);
    }, 130);
  }

  function handleStepBack() {
    setOpenMenu(null);
    if (depth > 1) {
      const prevEntry = navIndex > 0 ? navHistory[navIndex - 1] : undefined;
      if (stacksEqual(prevEntry, topicStack.slice(0, -1))) {
        onGoBack();
        return;
      }
      onPopTopic();
      return;
    }
    if (canGoBack) {
      onGoBack();
    }
  }

  const backMenuItems = useMemo<StackMenuItem[]>(() => {
    if (depth > 1) {
      const items: StackMenuItem[] = [];
      for (let i = depth - 2; i >= 0; i -= 1) {
        const name = topicStack[i];
        const prev = i > 0 ? topicStack[i - 1] : null;
        const summary = topicMap.get(name);
        items.push({
          key: `depth:${i}:${name}`,
          topicName: name,
          label: summary?.displayTitle || shortTopicLabel(name, prev),
          badge: `L${i + 1}`,
          tone: summary ? topicStatusTone(summary) : statusTone("idle"),
          onSelect: () => {
            setOpenMenu(null);
            onJumpDepth(i);
          },
        });
      }
      return items;
    }
    if (!canGoBack || navIndex <= 0) return [];
    const items: StackMenuItem[] = [];
    const start = Math.max(0, navIndex - 10);
    for (let i = navIndex - 1; i >= start; i -= 1) {
      const stack = navHistory[i];
      if (!stack?.length) continue;
      const name = stack[stack.length - 1];
      const prev = stack.length > 1 ? stack[stack.length - 2] : null;
      const summary = topicMap.get(name);
      items.push({
        key: `hist-back:${i}:${name}`,
        topicName: name,
        label: summary?.displayTitle || shortTopicLabel(name, prev),
        badge: stack.length > 1 ? `${stack.length} 层` : "历史",
        tone: summary ? topicStatusTone(summary) : statusTone("idle"),
        onSelect: () => {
          setOpenMenu(null);
          onJumpHistory(i);
        },
      });
    }
    return items;
  }, [canGoBack, depth, navHistory, navIndex, onJumpDepth, onJumpHistory, topicMap, topicStack]);

  const forwardMenuItems = useMemo<StackMenuItem[]>(() => {
    if (!canGoForward || navIndex < 0) return [];
    const items: StackMenuItem[] = [];
    const end = Math.min(navHistory.length, navIndex + 11);
    for (let i = navIndex + 1; i < end; i += 1) {
      const stack = navHistory[i];
      if (!stack?.length) continue;
      const name = stack[stack.length - 1];
      const prev = stack.length > 1 ? stack[stack.length - 2] : null;
      const summary = topicMap.get(name);
      items.push({
        key: `hist-fwd:${i}:${name}`,
        topicName: name,
        label: summary?.displayTitle || shortTopicLabel(name, prev),
        badge: stack.length > 1 ? `L${stack.length}` : "前进",
        tone: summary ? topicStatusTone(summary) : statusTone("idle"),
        onSelect: () => {
          setOpenMenu(null);
          onJumpHistory(i);
        },
      });
    }
    return items;
  }, [canGoForward, navHistory, navIndex, onJumpHistory, topicMap]);

  const routeNav = showRouteNav ? (
    <div className="drawer-route-nav" data-drawer-route-nav>
      <div
        className="drawer-nav-anchor"
        onMouseEnter={() => {
          if (canStepBack && backMenuItems.length > 0) openHoverMenu("back");
        }}
        onMouseLeave={scheduleCloseMenu}
      >
        <button
          type="button"
          className={cn(
            "drawer-nav-btn",
            openMenu === "back" && "is-active",
          )}
          disabled={!canStepBack}
          aria-label={depth > 1 ? "返回上一层 (⌘[)" : "后退 (⌘[)"}
          aria-expanded={openMenu === "back"}
          title={
            !canStepBack
              ? "暂无可返回历史"
              : depth > 1
                ? `返回 ${shortTopicLabel(topicStack[depth - 2])}（第 ${depth} 层 · 悬停展开路由栈 · ⌘[）`
                : "后退（悬停查看历史 · ⌘[）"
          }
          data-nav-action="back"
          onClick={handleStepBack}
        >
          <ChevronLeft className="h-3.5 w-3.5" />
        </button>

        {canStepBack && openMenu === "back" && backMenuItems.length > 0 ? (
          <div
            className="drawer-stack-dropdown"
            role="menu"
            aria-label="路由栈历史"
            data-route-stack-menu="back"
            onMouseEnter={() => openHoverMenu("back")}
            onMouseLeave={scheduleCloseMenu}
          >
            <div className="drawer-stack-dropdown-head">
              {depth > 1 ? "路由栈（点击直达）" : "最近浏览"}
            </div>
            {backMenuItems.map((item) => (
              <button
                key={item.key}
                type="button"
                role="menuitem"
                className="drawer-stack-item"
                title={item.topicName}
                data-route-stack-item={item.topicName}
                onClick={item.onSelect}
              >
                <span className={cn("drawer-stack-dot", `tone-${item.tone}`)} />
                <span className="drawer-stack-label font-mono">
                  {item.label}
                </span>
                <span className="drawer-stack-badge font-mono tabular">
                  {item.badge}
                </span>
              </button>
            ))}
          </div>
        ) : null}
      </div>

      <div
        className="drawer-nav-anchor"
        onMouseEnter={() => {
          if (canGoForward && forwardMenuItems.length > 0) {
            openHoverMenu("forward");
          }
        }}
        onMouseLeave={scheduleCloseMenu}
      >
        <button
          type="button"
          className={cn(
            "drawer-nav-btn",
            openMenu === "forward" && "is-active",
          )}
          disabled={!canGoForward}
          aria-label="前进 (⌘])"
          aria-expanded={openMenu === "forward"}
          title={
            canGoForward ? "前进（悬停查看前进栈 · ⌘]）" : "已是最新位置"
          }
          data-nav-action="forward"
          onClick={() => {
            if (!canGoForward) return;
            setOpenMenu(null);
            onGoForward();
          }}
        >
          <ChevronRight className="h-3.5 w-3.5" />
        </button>

        {canGoForward && openMenu === "forward" && forwardMenuItems.length > 0 ? (
          <div
            className="drawer-stack-dropdown"
            role="menu"
            aria-label="前进历史"
            data-route-stack-menu="forward"
            onMouseEnter={() => openHoverMenu("forward")}
            onMouseLeave={scheduleCloseMenu}
          >
            <div className="drawer-stack-dropdown-head">前进历史</div>
            {forwardMenuItems.map((item) => (
              <button
                key={item.key}
                type="button"
                role="menuitem"
                className="drawer-stack-item"
                title={item.topicName}
                data-route-stack-item={item.topicName}
                onClick={item.onSelect}
              >
                <span className={cn("drawer-stack-dot", `tone-${item.tone}`)} />
                <span className="drawer-stack-label font-mono">
                  {item.label}
                </span>
                <span className="drawer-stack-badge font-mono tabular">
                  {item.badge}
                </span>
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  ) : null;

  return (
    <div
      className="inspector-dock"
      data-inspector-dock
      data-stack-depth={depth}
    >
      <div
        className="inspector-pane is-single"
        data-inspector-pane="drawer"
        data-pane-depth={activeIndex}
      >
        <Inspector
          topics={topics}
          scopes={scopes}
          latestEvents={latestEvents}
          selectedTopic={activeTopic}
          parentPaneTopic={parentPaneTopic}
          paneDepth={activeIndex}
          navTransition={navTransition}
          routeNav={routeNav}
          paneRole={depth >= 2 ? "drilled" : "primary"}
          overviewGeneratedAt={overviewGeneratedAt}
          wide={wide}
          onToggleWide={onToggleWide}
          onSelect={(name) => onPushTopic(name, activeIndex)}
          onDrill={(name) => onPushTopic(name, activeIndex)}
          onRefresh={onRefresh}
          onCollapse={onCollapse}
          closeLabel="收起检视器"
        />
      </div>
    </div>
  );
}

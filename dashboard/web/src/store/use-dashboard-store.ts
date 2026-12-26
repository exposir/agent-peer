// [INPUT]: 依赖 zustand（含 persist JSON 存储中间件）及 ../lib/board、../lib/filters、../lib/inspector、../types 的 CanvasVisualMode 类型与排序规范化函数
// [OUTPUT]: 导出 useDashboardStore，集中持有主题、视图模式、画布模式、空间拓扑/时序泳道视觉模式与隐藏已完成开关、筛选条件、置顶与列序、无极路由栈（drill/jump/back/forward）、缺失话题路由历史同步剪枝及抽屉折叠态
// [POS]: dashboard/web/src/store 的全局客户端 UI 状态唯一真源，持久化用户偏好并在 JSDOM 无 localStorage 时无缝回退内存存储
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";

import {
  DEFAULT_COLUMN_ORDER,
  moveItem,
  orderColumns,
  type BoardColumnId,
  type BoardScope,
  type ColumnOrder,
  type ManualOrders,
  type ReadonlyColumnId,
} from "../lib/board";
import { EMPTY_FILTERS, type DashboardFilters } from "../lib/filters";
import type { CanvasMode } from "../lib/canvas-layout";
import type { CanvasVisualMode } from "../types";
import {
  DEFAULT_INSPECTOR_TAB_ORDER,
  orderInspectorTabs,
  type InspectorTab,
} from "../lib/inspector";

export type ThemeMode = "dark" | "light";
export type DashboardView = "board" | "tree" | "canvas";

const MAX_NAV_HISTORY = 60;

const memoryValues = new Map<string, string>();
const fallbackStorage: StateStorage = {
  getItem: (name) => memoryValues.get(name) ?? null,
  setItem: (name, value) => {
    memoryValues.set(name, value);
  },
  removeItem: (name) => {
    memoryValues.delete(name);
  },
};

function browserStorage() {
  if (typeof window === "undefined") return fallbackStorage;
  try {
    return window.localStorage;
  } catch {
    return fallbackStorage;
  }
}

function stacksEqual(left: string[], right: string[]) {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function normalizeStack(stack: string[]) {
  const out: string[] = [];
  for (const item of stack) {
    const trimmed = String(item || "").trim();
    if (!trimmed) continue;
    out.push(trimmed);
  }
  return out;
}

function commitStack(
  state: {
    topicStack: string[];
    navHistory: string[][];
    navIndex: number;
  },
  rawStack: string[],
  replaceHistory = false,
) {
  const nextStack = normalizeStack(rawStack);
  const selectedTopic = nextStack.length ? nextStack[nextStack.length - 1] : null;
  if (stacksEqual(state.topicStack, nextStack)) {
    return {
      topicStack: state.topicStack,
      selectedTopic,
      navHistory: state.navHistory,
      navIndex: state.navIndex,
    };
  }
  if (nextStack.length === 0) {
    return {
      topicStack: [],
      selectedTopic: null,
      navHistory: state.navHistory,
      navIndex: state.navIndex,
    };
  }

  let nextHistory: string[][];
  let nextIndex: number;
  if (replaceHistory || state.navHistory.length === 0 || state.navIndex < 0) {
    if (state.navHistory.length === 0 || state.navIndex < 0) {
      nextHistory = [nextStack];
      nextIndex = 0;
    } else {
      nextHistory = state.navHistory.slice(0, state.navIndex + 1);
      nextHistory[state.navIndex] = nextStack;
      nextIndex = state.navIndex;
    }
  } else {
    const truncated = state.navHistory.slice(0, state.navIndex + 1);
    if (stacksEqual(truncated[truncated.length - 1], nextStack)) {
      nextHistory = truncated;
      nextIndex = truncated.length - 1;
    } else {
      nextHistory = [...truncated, nextStack];
      if (nextHistory.length > MAX_NAV_HISTORY) {
        nextHistory = nextHistory.slice(nextHistory.length - MAX_NAV_HISTORY);
      }
      nextIndex = nextHistory.length - 1;
    }
  }

  return {
    topicStack: nextStack,
    selectedTopic,
    navHistory: nextHistory,
    navIndex: nextIndex,
  };
}

export const COLLAPSED_DEFAULT: Record<BoardColumnId, boolean> = {
  pinned: true,
  attention: false,
  running: false,
  unmerged: false,
  done: false,
  failed: true,
};

export const DASHBOARD_STORE_KEY = "peer-dashboard:board-preferences";

export interface DashboardPreferences {
  theme: ThemeMode;
  view: DashboardView;
  canvasMode: CanvasMode;
  canvasVisualMode: CanvasVisualMode;
  canvasHideCompleted: boolean;
  boardScope: BoardScope;
  filters: DashboardFilters;
  columnOrder: ColumnOrder;
  inspectorTabOrder: InspectorTab[];
  collapsedColumns: Record<BoardColumnId, boolean>;
  pinnedTopicNames: string[];
  manualOrders: ManualOrders;
  selectedTopic: string | null;
  inspectorOpen: boolean;
}

export interface NavTransition {
  seq: number;
  kind: "push" | "restore" | "reset";
}

export interface DashboardNavigationState {
  topicStack: string[];
  navHistory: string[][];
  navIndex: number;
  navTransition: NavTransition;
  familyExpandOverrides: Record<string, boolean>;
  familyShowAll: Record<string, boolean>;
}

interface DashboardActions {
  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  setView: (view: DashboardView) => void;
  setCanvasMode: (canvasMode: CanvasMode) => void;
  setCanvasVisualMode: (canvasVisualMode: CanvasVisualMode) => void;
  setCanvasHideCompleted: (canvasHideCompleted: boolean) => void;
  setBoardScope: (boardScope: BoardScope) => void;
  setFilter: (patch: Partial<DashboardFilters>) => void;
  resetFilters: () => void;
  setSelectedTopic: (
    name: string | null,
    options?: { replaceHistory?: boolean },
  ) => void;
  setTopicStack: (
    stack: string[],
    options?: { replaceHistory?: boolean },
  ) => void;
  pushTopic: (name: string, fromDepth?: number) => void;
  popTopic: () => void;
  jumpToStackDepth: (depth: number) => void;
  goBack: () => string[] | null;
  goForward: () => string[] | null;
  jumpToHistoryIndex: (index: number) => string[] | null;
  restoreStackFromBrowser: (stack: string[]) => void;
  pruneMissingTopics: (validNames: Set<string>) => void;
  setInspectorOpen: (open: boolean) => void;
  setColumnOrder: (order: ColumnOrder) => void;
  moveColumn: (active: BoardColumnId, over: BoardColumnId) => void;
  setInspectorTabOrder: (order: InspectorTab[]) => void;
  moveInspectorTab: (active: InspectorTab, over: InspectorTab) => void;
  toggleColumnCollapsed: (column: BoardColumnId) => void;
  pinTopic: (name: string) => void;
  unpinTopic: (name: string) => void;
  togglePinnedTopic: (name: string) => void;
  setPinnedOrder: (names: string[]) => void;
  setManualOrder: (column: ReadonlyColumnId, names: string[]) => void;
  setFamilyExpanded: (topicName: string, expanded: boolean) => void;
  setFamilyShowAll: (topicName: string, showAll: boolean) => void;
}

export type DashboardStore = DashboardPreferences &
  DashboardNavigationState &
  DashboardActions;

const initialPreferences: DashboardPreferences = {
  theme: "dark",
  view: "board",
  canvasMode: "active",
  canvasVisualMode: "dag",
  canvasHideCompleted: true,
  boardScope: "roots",
  filters: { ...EMPTY_FILTERS },
  columnOrder: [...DEFAULT_COLUMN_ORDER],
  inspectorTabOrder: [...DEFAULT_INSPECTOR_TAB_ORDER],
  collapsedColumns: { ...COLLAPSED_DEFAULT },
  pinnedTopicNames: [],
  manualOrders: {},
  selectedTopic: null,
  inspectorOpen: true,
};

const initialNavigation: DashboardNavigationState = {
  topicStack: [],
  navHistory: [],
  navIndex: -1,
  navTransition: { seq: 0, kind: "reset" },
  familyExpandOverrides: {},
  familyShowAll: {},
};

export const useDashboardStore = create<DashboardStore>()(
  persist(
    (set, get) => ({
      ...initialPreferences,
      ...initialNavigation,
      setTheme: (theme) => set({ theme }),
      toggleTheme: () =>
        set({ theme: get().theme === "dark" ? "light" : "dark" }),
      setView: (view) => set({ view }),
      setCanvasMode: (canvasMode) => set({ canvasMode }),
      setCanvasVisualMode: (canvasVisualMode) =>
        set({ canvasVisualMode }),
      setCanvasHideCompleted: (canvasHideCompleted) =>
        set({ canvasHideCompleted }),
      setBoardScope: (boardScope) => set({ boardScope }),
      setFilter: (patch) =>
        set({ filters: { ...get().filters, ...patch } }),
      resetFilters: () => set({ filters: { ...EMPTY_FILTERS } }),
      setSelectedTopic: (name, options) =>
        set((state) => ({
          ...commitStack(
            state,
            name ? [name] : [],
            Boolean(options?.replaceHistory),
          ),
          navTransition: { seq: state.navTransition.seq + 1, kind: "reset" },
        })),
      setTopicStack: (stack, options) =>
        set((state) => ({
          ...commitStack(state, stack, Boolean(options?.replaceHistory)),
          navTransition: { seq: state.navTransition.seq + 1, kind: "reset" },
        })),
      pushTopic: (name, fromDepth) =>
        set((state) => {
          const trimmed = String(name || "").trim();
          if (!trimmed) return state;
          const base =
            typeof fromDepth === "number" &&
            fromDepth >= 0 &&
            fromDepth < state.topicStack.length
              ? state.topicStack.slice(0, fromDepth + 1)
              : state.topicStack;
          const nextStack = [...base, trimmed];
          return {
            ...commitStack(state, nextStack, false),
            navTransition: { seq: state.navTransition.seq + 1, kind: "push" },
          };
        }),
      popTopic: () =>
        set((state) => {
          if (state.topicStack.length <= 1) return state;
          return {
            ...commitStack(state, state.topicStack.slice(0, -1), false),
            navTransition: { seq: state.navTransition.seq + 1, kind: "restore" },
          };
        }),
      jumpToStackDepth: (depth) =>
        set((state) => {
          if (depth < 0 || depth >= state.topicStack.length) return state;
          return {
            ...commitStack(state, state.topicStack.slice(0, depth + 1), false),
            navTransition: { seq: state.navTransition.seq + 1, kind: "restore" },
          };
        }),
      goBack: () => {
        const state = get();
        if (state.navIndex <= 0) return null;
        const nextIndex = state.navIndex - 1;
        const target = state.navHistory[nextIndex];
        if (!target) return null;
        set({
          navIndex: nextIndex,
          topicStack: target,
          selectedTopic: target[target.length - 1] ?? null,
          navTransition: { seq: state.navTransition.seq + 1, kind: "restore" },
        });
        return target;
      },
      goForward: () => {
        const state = get();
        if (state.navIndex < 0 || state.navIndex >= state.navHistory.length - 1) {
          return null;
        }
        const nextIndex = state.navIndex + 1;
        const target = state.navHistory[nextIndex];
        if (!target) return null;
        set({
          navIndex: nextIndex,
          topicStack: target,
          selectedTopic: target[target.length - 1] ?? null,
          navTransition: { seq: state.navTransition.seq + 1, kind: "restore" },
        });
        return target;
      },
      jumpToHistoryIndex: (index) => {
        const state = get();
        if (index < 0 || index >= state.navHistory.length) return null;
        const target = state.navHistory[index];
        if (!target) return null;
        set({
          navIndex: index,
          topicStack: target,
          selectedTopic: target[target.length - 1] ?? null,
          navTransition: { seq: state.navTransition.seq + 1, kind: "restore" },
        });
        return target;
      },
      restoreStackFromBrowser: (stack) =>
        set((state) => {
          const next = normalizeStack(stack);
          const selectedTopic = next.length ? next[next.length - 1] : null;
          // Match existing history entry if available so back/forward buttons stay in sync
          const matchIndex = state.navHistory.findIndex((entry) =>
            stacksEqual(entry, next),
          );
          return {
            topicStack: next,
            selectedTopic,
            navIndex: matchIndex >= 0 ? matchIndex : state.navIndex,
            navTransition: { seq: state.navTransition.seq + 1, kind: "restore" },
          };
        }),
      pruneMissingTopics: (validNames) =>
        set((state) => {
          const pruneStack = (stack: string[]) =>
            stack.filter((name) => validNames.has(name));
          const filteredStack = pruneStack(state.topicStack);
          const stackChanged = !stacksEqual(filteredStack, state.topicStack);
          const nextHistory: string[][] = [];
          let nextIndex = -1;
          let historyChanged = false;
          for (let index = 0; index < state.navHistory.length; index += 1) {
            const entry = state.navHistory[index];
            const pruned = pruneStack(entry);
            if (!stacksEqual(pruned, entry)) historyChanged = true;
            if (pruned.length === 0) {
              historyChanged = true;
              continue;
            }
            const isCurrent = index === state.navIndex;
            const duplicate =
              nextHistory.length > 0 &&
              stacksEqual(nextHistory[nextHistory.length - 1], pruned);
            if (duplicate) {
              historyChanged = true;
              if (isCurrent) nextIndex = nextHistory.length - 1;
              continue;
            }
            if (isCurrent) nextIndex = nextHistory.length;
            nextHistory.push(pruned);
          }
          if (!stackChanged && !historyChanged) return state;
          if (nextHistory.length === 0) {
            nextIndex = -1;
          } else if (nextIndex < 0) {
            nextIndex = Math.min(
              Math.max(state.navIndex, 0),
              nextHistory.length - 1,
            );
          }
          return {
            topicStack: filteredStack,
            selectedTopic: filteredStack.length
              ? filteredStack[filteredStack.length - 1]
              : null,
            navHistory: nextHistory,
            navIndex: nextIndex,
          };
        }),
      setInspectorOpen: (inspectorOpen) => set({ inspectorOpen }),
      setColumnOrder: (columnOrder) =>
        set({ columnOrder: orderColumns(columnOrder) }),
      moveColumn: (active, over) => {
        const current = orderColumns(get().columnOrder);
        const from = current.indexOf(active);
        const to = current.indexOf(over);
        if (from < 0 || to < 0 || from === to) return;
        set({ columnOrder: moveItem(current, from, to) });
      },
      setInspectorTabOrder: (order) =>
        set({ inspectorTabOrder: orderInspectorTabs(order) }),
      moveInspectorTab: (active, over) => {
        const current = orderInspectorTabs(get().inspectorTabOrder);
        const from = current.indexOf(active);
        const to = current.indexOf(over);
        if (from < 0 || to < 0 || from === to) return;
        set({ inspectorTabOrder: moveItem(current, from, to) });
      },
      toggleColumnCollapsed: (column) =>
        set({
          collapsedColumns: {
            ...get().collapsedColumns,
            [column]: !get().collapsedColumns[column],
          },
        }),
      pinTopic: (name) =>
        set((state) => ({
          pinnedTopicNames: state.pinnedTopicNames.includes(name)
            ? state.pinnedTopicNames
            : [...state.pinnedTopicNames, name],
          collapsedColumns: {
            ...state.collapsedColumns,
            pinned: false,
          },
        })),
      unpinTopic: (name) =>
        set((state) => {
          const pinnedTopicNames = state.pinnedTopicNames.filter(
            (topic) => topic !== name,
          );
          return {
            pinnedTopicNames,
            collapsedColumns: {
              ...state.collapsedColumns,
              pinned:
                pinnedTopicNames.length === 0
                  ? true
                  : state.collapsedColumns.pinned,
            },
          };
        }),
      togglePinnedTopic: (name) => {
        if (get().pinnedTopicNames.includes(name)) get().unpinTopic(name);
        else get().pinTopic(name);
      },
      setPinnedOrder: (pinnedTopicNames) =>
        set((state) => {
          const next = [...new Set(pinnedTopicNames)];
          return {
            pinnedTopicNames: next,
            collapsedColumns: {
              ...state.collapsedColumns,
              pinned: next.length === 0 ? true : false,
            },
          };
        }),
      setManualOrder: (column, names) =>
        set({
          manualOrders: {
            ...get().manualOrders,
            [column]: [...new Set(names)],
          },
        }),
      setFamilyExpanded: (topicName, expanded) =>
        set((state) => ({
          familyExpandOverrides: {
            ...state.familyExpandOverrides,
            [topicName]: expanded,
          },
        })),
      setFamilyShowAll: (topicName, showAll) =>
        set((state) => ({
          familyShowAll: {
            ...state.familyShowAll,
            [topicName]: showAll,
          },
        })),
    }),
    {
      name: DASHBOARD_STORE_KEY,
      version: 1,
      storage: createJSONStorage(browserStorage),
      partialize: (state): DashboardPreferences => ({
        theme: state.theme,
        view: state.view,
        canvasMode: state.canvasMode,
        canvasVisualMode: state.canvasVisualMode,
        canvasHideCompleted: state.canvasHideCompleted,
        boardScope: state.boardScope,
        filters: { ...EMPTY_FILTERS },
        columnOrder: state.columnOrder,
        inspectorTabOrder: state.inspectorTabOrder,
        collapsedColumns: state.collapsedColumns,
        pinnedTopicNames: state.pinnedTopicNames,
        manualOrders: state.manualOrders,
        selectedTopic: null,
        inspectorOpen: state.inspectorOpen,
      }),
      merge: (persisted, current) => {
        const value = persisted as Partial<DashboardPreferences>;
        const view: DashboardView =
          value.view === "tree" || value.view === "canvas"
            ? value.view
            : "board";
        const canvasMode: CanvasMode =
          value.canvasMode === "recent" ? "recent" : "active";
        const canvasVisualMode: CanvasVisualMode =
          value.canvasVisualMode === "swimlane" ? "swimlane" : "dag";
        const canvasHideCompleted =
          typeof value.canvasHideCompleted === "boolean"
            ? value.canvasHideCompleted
            : true;
        const boardScope: BoardScope =
          value.boardScope === "all" || value.boardScope === "orchestrated"
            ? value.boardScope
            : "roots";
        return {
          ...current,
          ...value,
          view,
          canvasMode,
          canvasVisualMode,
          canvasHideCompleted,
          boardScope,
          filters: { ...EMPTY_FILTERS },
          selectedTopic: null,
          ...initialNavigation,
          inspectorOpen: value.inspectorOpen ?? true,
          columnOrder: orderColumns(value.columnOrder || DEFAULT_COLUMN_ORDER),
          inspectorTabOrder: orderInspectorTabs(
            value.inspectorTabOrder || DEFAULT_INSPECTOR_TAB_ORDER,
          ),
          collapsedColumns: {
            ...COLLAPSED_DEFAULT,
            ...(value.collapsedColumns || {}),
          },
        };
      },
    },
  ),
);

export function resetDashboardStoreForTests() {
  memoryValues.clear();
  if (typeof window !== "undefined") {
    window.localStorage?.removeItem(DASHBOARD_STORE_KEY);
  }
  useDashboardStore.setState({
    ...initialPreferences,
    ...initialNavigation,
  });
}

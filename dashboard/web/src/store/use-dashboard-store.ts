import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";

import {
  DEFAULT_COLUMN_ORDER,
  moveItem,
  orderColumns,
  type BoardColumnId,
  type ColumnOrder,
  type ManualOrders,
  type ReadonlyColumnId,
} from "../lib/board";
import { EMPTY_FILTERS, type DashboardFilters } from "../lib/filters";

export type ThemeMode = "dark" | "light";
export type DashboardView = "board" | "tree";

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
  filters: DashboardFilters;
  columnOrder: ColumnOrder;
  collapsedColumns: Record<BoardColumnId, boolean>;
  pinnedTopicNames: string[];
  manualOrders: ManualOrders;
  selectedTopic: string | null;
  inspectorOpen: boolean;
}

interface DashboardActions {
  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  setView: (view: DashboardView) => void;
  setFilter: (patch: Partial<DashboardFilters>) => void;
  resetFilters: () => void;
  setSelectedTopic: (name: string | null) => void;
  setInspectorOpen: (open: boolean) => void;
  setColumnOrder: (order: ColumnOrder) => void;
  moveColumn: (active: BoardColumnId, over: BoardColumnId) => void;
  toggleColumnCollapsed: (column: BoardColumnId) => void;
  pinTopic: (name: string) => void;
  unpinTopic: (name: string) => void;
  togglePinnedTopic: (name: string) => void;
  setPinnedOrder: (names: string[]) => void;
  setManualOrder: (column: ReadonlyColumnId, names: string[]) => void;
}

export type DashboardStore = DashboardPreferences & DashboardActions;

const initialPreferences: DashboardPreferences = {
  theme: "dark",
  view: "board",
  filters: { ...EMPTY_FILTERS },
  columnOrder: [...DEFAULT_COLUMN_ORDER],
  collapsedColumns: { ...COLLAPSED_DEFAULT },
  pinnedTopicNames: [],
  manualOrders: {},
  selectedTopic: null,
  inspectorOpen: true,
};

export const useDashboardStore = create<DashboardStore>()(
  persist(
    (set, get) => ({
      ...initialPreferences,
      setTheme: (theme) => set({ theme }),
      toggleTheme: () =>
        set({ theme: get().theme === "dark" ? "light" : "dark" }),
      setView: (view) => set({ view }),
      setFilter: (patch) =>
        set({ filters: { ...get().filters, ...patch } }),
      resetFilters: () => set({ filters: { ...EMPTY_FILTERS } }),
      setSelectedTopic: (selectedTopic) => set({ selectedTopic }),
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
    }),
    {
      name: DASHBOARD_STORE_KEY,
      version: 1,
      storage: createJSONStorage(browserStorage),
      partialize: (state): DashboardPreferences => ({
        theme: state.theme,
        view: state.view,
        filters: { ...EMPTY_FILTERS },
        columnOrder: state.columnOrder,
        collapsedColumns: state.collapsedColumns,
        pinnedTopicNames: state.pinnedTopicNames,
        manualOrders: state.manualOrders,
        selectedTopic: null,
        inspectorOpen: state.inspectorOpen,
      }),
      merge: (persisted, current) => {
        const value = persisted as Partial<DashboardPreferences>;
        const view: DashboardView = value.view === "tree" ? "tree" : "board";
        return {
          ...current,
          ...value,
          view,
          filters: { ...EMPTY_FILTERS },
          selectedTopic: null,
          inspectorOpen: value.inspectorOpen ?? true,
          columnOrder: orderColumns(value.columnOrder || DEFAULT_COLUMN_ORDER),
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
  useDashboardStore.setState(initialPreferences);
}

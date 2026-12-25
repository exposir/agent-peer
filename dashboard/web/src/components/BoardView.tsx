// [INPUT]: 依赖 @dnd-kit/core、@dnd-kit/sortable、../hooks/use-virtual-window、../lib/board、../lib/board-dnd 与 ./TopicCard
// [OUTPUT]: 导出 BoardView 五列看板视图（支持列顺序拖拽、卡片置顶与跨列排序、needs_you 注意力归列、空置顶轨折叠、长列虚拟滚动与批量清锁）
// [POS]: dashboard/web/src/components 的默认主舞台视图，承载话题状态分列总览与直接拖拽编排
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { useCallback, useMemo, useState } from "react";
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  horizontalListSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  BadgeCheck,
  ChevronDown,
  ChevronRight,
  CircleX,
  GitBranch,
  GripHorizontal,
  LockKeyholeOpen,
  Pin,
  Play,
  TriangleAlert,
} from "lucide-react";

import {
  buildBoardColumns,
  moveItem,
  type BoardColumnId,
  type BoardColumnModel,
} from "../lib/board";
import { planTopicDrop } from "../lib/board-dnd";
import { boardCollisionDetection } from "../lib/dnd-collision";
import { buildScopeLookup, resolveTopicHost } from "../lib/host-scope";
import { useDashboardStore } from "../store/use-dashboard-store";
import { useToastStore } from "../store/use-toast-store";
import type { LatestEventMap } from "../hooks/use-latest-events";
import type { ScopeState, TopicSummary } from "../types";
import { cn } from "../lib/utils";
import { useTopicCloseActions } from "../hooks/use-topic-close-actions";
import { useVirtualWindow } from "../hooks/use-virtual-window";
import { ConfirmDialog } from "./ui/dialogs";
import { Button, IconButton } from "./ui/primitives";
import { TopicCard } from "./TopicCard";

const COLUMN_ICONS = {
  pinned: Pin,
  attention: TriangleAlert,
  running: Play,
  unmerged: GitBranch,
  done: BadgeCheck,
  failed: CircleX,
};

interface ActiveDrag {
  type: "column" | "topic";
  columnId: BoardColumnId;
  topic?: TopicSummary;
}

function SortableColumn({
  column,
  index,
  topics,
  scopeLookup,
  latestEvents,
  selectedTopic,
  activeDragType,
  onSelect,
  onSelectChild,
  onRequestClose,
  onRequestClearDeadlocks,
}: {
  column: BoardColumnModel;
  index: number;
  topics: TopicSummary[];
  scopeLookup: Map<string, string>;
  latestEvents: LatestEventMap;
  selectedTopic: string | null;
  activeDragType: "column" | "topic" | null;
  onSelect: (name: string) => void;
  onSelectChild?: (rootName: string, childName: string, fullPath?: string[]) => void;
  onRequestClose: (topic: TopicSummary) => void;
  onRequestClearDeadlocks: (topics: TopicSummary[]) => void;
}) {
  const pinnedTopicNames = useDashboardStore((state) => state.pinnedTopicNames);
  const pinnedSet = useMemo(() => new Set(pinnedTopicNames), [pinnedTopicNames]);
  const collapsed = useDashboardStore(
    (state) => state.collapsedColumns[column.id],
  );
  const toggleCollapsed = useDashboardStore(
    (state) => state.toggleColumnCollapsed,
  );
  const togglePinned = useDashboardStore((state) => state.togglePinnedTopic);
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: column.id,
    data: { type: "column", columnId: column.id },
  });
  const { setNodeRef: setDropNodeRef, isOver } = useDroppable({
    id: `column-drop:${column.id}`,
    data: { type: "column-drop", columnId: column.id },
  });
  const virtual = useVirtualWindow({
    count: topics.length,
    estimateHeight: 156,
    overscan: 5,
    threshold: 28,
    enabled: !collapsed && column.id !== "pinned",
  });
  const setBodyRef = useCallback(
    (node: HTMLDivElement | null) => {
      setDropNodeRef(node);
      (
        virtual.containerRef as React.MutableRefObject<HTMLDivElement | null>
      ).current = node;
    },
    [setDropNodeRef, virtual.containerRef],
  );
  const visibleTopics = useMemo(
    () =>
      virtual.virtualized
        ? topics.slice(virtual.start, virtual.end)
        : topics,
    [topics, virtual.end, virtual.start, virtual.virtualized],
  );
  const Icon = COLUMN_ICONS[column.id];
  const deadlockTopics = useMemo(() => {
    if (column.id !== "attention") return [];
    const seen = new Set<string>();
    const out: TopicSummary[] = [];
    for (const topic of column.topics) {
      if (topic.status === "deadlock" && !seen.has(topic.name)) {
        seen.add(topic.name);
        out.push(topic);
      }
      const family = column.rollups?.get(topic.name);
      if (family) {
        for (const child of family.descendants) {
          if (child.status === "deadlock" && !seen.has(child.name)) {
            seen.add(child.name);
            out.push(child);
          }
        }
      }
    }
    return out;
  }, [column.id, column.rollups, column.topics]);
  const itemIds = useMemo(
    () => visibleTopics.map((topic) => `topic:${column.id}:${topic.name}`),
    [column.id, visibleTopics],
  );
  const stableColumnTransform =
    activeDragType === "topic" ? undefined : CSS.Transform.toString(transform);

  function toggleCollapsedColumn() {
    toggleCollapsed(column.id);
  }

  return (
    <section
      ref={setNodeRef}
      style={{
        transform: stableColumnTransform,
        transition,
        opacity: isDragging ? 0.35 : 1,
        animationDelay: `${index * 35}ms`,
      }}
      className={cn(
        "kanban-column board-column-enter",
        collapsed && "is-collapsed",
        isOver && "is-drop-over",
        `column-${column.id}`,
      )}
      data-column={column.id}
      data-collapsed={collapsed ? "true" : "false"}
      role={collapsed ? "button" : undefined}
      tabIndex={collapsed ? 0 : undefined}
      aria-label={collapsed ? `展开 ${column.title} 列` : undefined}
      onClick={collapsed ? toggleCollapsedColumn : undefined}
      onKeyDown={
        collapsed
          ? (event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                toggleCollapsedColumn();
              }
            }
          : undefined
      }
    >
      {collapsed ? (
        <div ref={setDropNodeRef} className="collapsed-column-rail">
          <button
            type="button"
            className="column-drag collapsed-drag"
            aria-label={`拖拽 ${column.title} 列`}
            onClick={(event) => event.stopPropagation()}
            {...attributes}
            {...listeners}
          >
            <GripHorizontal className="h-3.5 w-3.5" />
          </button>
          <span className="collapsed-column-icon">
            <Icon className="h-3.5 w-3.5" />
          </span>
          <span className="collapsed-column-title">{column.title}</span>
          <span className="collapsed-column-count font-mono tabular">
            {column.topics.length}
          </span>
        </div>
      ) : (
        <>
          <header className="kanban-header">
            <button
              type="button"
              className="column-drag"
              aria-label={`拖拽 ${column.title} 列`}
              {...attributes}
              {...listeners}
            >
              <GripHorizontal className="h-3.5 w-3.5" />
            </button>
            <span className="column-icon">
              <Icon className="h-3.5 w-3.5" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <h2 className="column-title">{column.title}</h2>
                <span className="column-count font-mono tabular">
                  {column.topics.length}
                </span>
              </div>
              <p className="column-description">{column.description}</p>
            </div>
            {deadlockTopics.length > 0 && (
              <Button
                size="xs"
                variant="danger"
                className="column-clear-deadlocks"
                data-column-action="clear-deadlocks"
                onClick={() => onRequestClearDeadlocks(deadlockTopics)}
              >
                <LockKeyholeOpen className="h-3 w-3" />
                清残留锁
              </Button>
            )}
            <IconButton
              label={`折叠 ${column.title}`}
              size="xs"
              onClick={toggleCollapsedColumn}
            >
              <ChevronDown className="h-3.5 w-3.5" />
            </IconButton>
          </header>

          <div ref={setBodyRef} className="kanban-body scroll-stable">
            {topics.length === 0 ? (
              <div className="column-empty">
                <span>暂无话题</span>
                {column.id === "pinned" && <span>拖入卡片或点击图钉</span>}
              </div>
            ) : (
              <SortableContext
                items={itemIds}
                strategy={verticalListSortingStrategy}
              >
                <div
                  className="space-y-2 p-2"
                  style={
                    virtual.virtualized
                      ? {
                          paddingTop: `${8 + virtual.topPad}px`,
                          paddingBottom: `${8 + virtual.bottomPad}px`,
                        }
                      : undefined
                  }
                >
                  {visibleTopics.map((topic) => (
                    <TopicCard
                      key={topic.name}
                      topic={topic}
                      columnId={column.id}
                      hostLabel={
                        !topic.parent
                          ? resolveTopicHost(topic, scopeLookup)?.shortLabel ??
                            null
                          : null
                      }
                      latestEvent={latestEvents[topic.name]}
                      latestEvents={latestEvents}
                      family={column.rollups?.get(topic.name)}
                      matchedDescendants={column.matchedDescendants?.get(topic.name)}
                      selected={selectedTopic === topic.name}
                      selectedTopic={selectedTopic}
                      pinned={pinnedSet.has(topic.name)}
                      onSelect={onSelect}
                      onSelectChild={onSelectChild}
                      onTogglePin={togglePinned}
                      onRequestClose={onRequestClose}
                    />
                  ))}
                </div>
              </SortableContext>
            )}
          </div>
        </>
      )}
    </section>
  );
}

export function BoardView({
  topics,
  scopes,
  latestEvents,
  onSelect,
  onSelectChild,
  onRefresh,
}: {
  topics: TopicSummary[];
  scopes?: ScopeState[];
  latestEvents: LatestEventMap;
  onSelect: (name: string) => void;
  onSelectChild?: (rootName: string, childName: string, fullPath?: string[]) => void;
  onRefresh?: () => void;
}) {
  const scopeLookup = useMemo(() => buildScopeLookup(scopes), [scopes]);
  const filters = useDashboardStore((state) => state.filters);
  const boardScope = useDashboardStore((state) => state.boardScope);
  const columnOrder = useDashboardStore((state) => state.columnOrder);
  const pinnedTopicNames = useDashboardStore((state) => state.pinnedTopicNames);
  const manualOrders = useDashboardStore((state) => state.manualOrders);
  const selectedTopic = useDashboardStore((state) => state.selectedTopic);
  const moveColumn = useDashboardStore((state) => state.moveColumn);
  const setManualOrder = useDashboardStore((state) => state.setManualOrder);
  const setPinnedOrder = useDashboardStore((state) => state.setPinnedOrder);
  const unpinTopic = useDashboardStore((state) => state.unpinTopic);
  const notify = useToastStore((state) => state.notify);
  const closeActions = useTopicCloseActions(onRefresh);
  const [activeDrag, setActiveDrag] = useState<ActiveDrag | null>(null);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );
  const columns = useMemo(
    () =>
      buildBoardColumns(topics, filters, {
        pinnedTopicNames,
        manualOrders,
        columnOrder,
        boardScope,
      }),
    [boardScope, columnOrder, filters, manualOrders, pinnedTopicNames, topics],
  );

  function onDragStart(event: DragStartEvent) {
    const data = event.active.data.current;
    if (!data) return;
    if (data.type === "column") {
      setActiveDrag({
        type: "column",
        columnId: data.columnId as BoardColumnId,
      });
      return;
    }
    if (data.type === "topic") {
      const topic = topics.find((item) => item.name === data.topicName);
      if (topic) {
        setActiveDrag({
          type: "topic",
          columnId: data.columnId as BoardColumnId,
          topic,
        });
      }
    }
  }

  function onDragEnd(event: DragEndEvent) {
    setActiveDrag(null);
    const { active, over } = event;
    if (!over) return;
    const source = active.data.current;
    const target = over.data.current;
    if (!source) return;

    if (source.type === "column") {
      const targetColumn =
        target?.type === "column"
          ? (target.columnId as BoardColumnId)
          : null;
      if (targetColumn && source.columnId !== targetColumn) {
        moveColumn(source.columnId as BoardColumnId, targetColumn);
      }
      return;
    }

    if (source.type !== "topic") return;
    const sourceColumn = source.columnId as BoardColumnId;
    const targetColumn =
      target?.type === "topic" || target?.type === "column-drop"
        ? (target.columnId as BoardColumnId)
        : target?.type === "column"
          ? (target.columnId as BoardColumnId)
          : null;
    if (!targetColumn) return;
    const topicName = source.topicName as string;
    const topic = topics.find((item) => item.name === topicName);
    if (!topic) return;
    const targetColumnModel = columns.find(
      (column) => column.id === targetColumn,
    );
    const effectiveStatus =
      targetColumnModel?.rollups?.get(topicName)?.effectiveStatus ||
      topic.status;
    const overTopicName =
      target?.type === "topic" ? (target.topicName as string) : null;
    const plan = planTopicDrop({
      sourceColumn,
      targetColumn,
      topicName,
      topicStatus: effectiveStatus,
      peerState: topic.peerState ?? null,
      overTopicName,
      pinnedTopicNames,
      targetColumnNames: (targetColumnModel?.topics || []).map(
        (item) => item.name,
      ),
    });

    if (plan.type === "none") return;
    if (plan.type === "blocked") {
      notify(plan.notice, "info");
      return;
    }
    if (plan.type === "pin" || plan.type === "reorder-pinned") {
      setPinnedOrder(plan.pinnedTopicNames);
      if (plan.type === "pin") notify("已置顶关注", "success");
      return;
    }
    if (plan.type === "unpin") {
      unpinTopic(topicName);
      if (plan.manualOrder) {
        setManualOrder(plan.manualOrder.column, plan.manualOrder.names);
      }
      if (plan.notice) notify(plan.notice, "info");
      return;
    }
    if (plan.type === "reorder-column") {
      setManualOrder(plan.column, plan.names);
    }
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={boardCollisionDetection}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragCancel={() => setActiveDrag(null)}
    >
      <SortableContext
        items={columns.map((column) => column.id)}
        strategy={horizontalListSortingStrategy}
      >
        <div className="kanban-board" data-peer-board>
          {columns.map((column, index) => (
            <SortableColumn
              key={column.id}
              column={column}
              index={index}
              topics={column.topics}
              scopeLookup={scopeLookup}
              latestEvents={latestEvents}
              selectedTopic={selectedTopic}
              activeDragType={activeDrag?.type || null}
              onSelect={onSelect}
              onSelectChild={onSelectChild}
              onRequestClose={closeActions.requestTopicClose}
              onRequestClearDeadlocks={closeActions.requestDeadlocksClose}
            />
          ))}
        </div>
      </SortableContext>
      <DragOverlay dropAnimation={null}>
        {activeDrag?.type === "topic" && activeDrag.topic ? (
          <div className="drag-overlay">
            <span className="drag-overlay-title">{activeDrag.topic.name}</span>
            <span className="drag-overlay-meta">
              {activeDrag.topic.agent || "agent?"} · {activeDrag.topic.status}
            </span>
          </div>
        ) : activeDrag?.type === "column" ? (
          <div className="drag-overlay drag-overlay-column">
            {activeDrag.columnId}
          </div>
        ) : null}
      </DragOverlay>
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
    </DndContext>
  );
}

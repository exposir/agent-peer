// [INPUT]: 依赖 ../types 的 RawEvent
// [OUTPUT]: 导出 createLogState、applySnapshot、applyAppend 与 resetLogState，基于 O(1) Set 去重与 1200 条滑窗裁剪增量日志
// [POS]: dashboard/web/src/lib 的流式日志有界状态机，保障长时间运行话题的 Live 内存与帧率恒定
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import type { RawEvent } from "../types";

export const MAX_LIVE_EVENTS = 1200;
export const MAX_RAW_TEXT_CHARS = 16_384;

export interface LogState {
  file: string;
  offset: number;
  events: RawEvent[];
  rawText: string;
  sequenceGap: boolean;
  awaitingSnapshot: boolean;
  /** Internal O(1) deduplication set carried across incremental appends */
  _seenKeys?: Set<string>;
}

function eventKey(event: RawEvent, index: number) {
  if (event.seq !== null && event.seq !== undefined) return `seq:${event.seq}`;
  return [
    "event",
    index,
    event.kind || "",
    event.title || "",
    event.detail || "",
  ].join("\u0000");
}

function capRawText(value: string): string {
  return value.length > MAX_RAW_TEXT_CHARS
    ? value.slice(-MAX_RAW_TEXT_CHARS)
    : value;
}

export function dedupeEvents(events: RawEvent[]) {
  const seen = new Set<string>();
  const out: RawEvent[] = [];
  for (let i = 0; i < events.length; i += 1) {
    const key = eventKey(events[i], i);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(events[i]);
  }
  return out;
}

export function createLogState(file = ""): LogState {
  return {
    file,
    offset: 0,
    events: [],
    rawText: "",
    sequenceGap: false,
    awaitingSnapshot: false,
    _seenKeys: new Set<string>(),
  };
}

export function applySnapshot(
  state: LogState,
  payload: Partial<LogState> & { bytes?: number; rawTail?: string },
): LogState {
  const offset = Math.max(0, Number(payload.offset ?? payload.bytes ?? 0));
  const deduped = dedupeEvents(
    Array.isArray(payload.events) ? payload.events : [],
  );
  const capped =
    deduped.length > MAX_LIVE_EVENTS
      ? deduped.slice(-MAX_LIVE_EVENTS)
      : deduped;
  const seen = new Set<string>();
  for (let i = 0; i < capped.length; i += 1) {
    seen.add(eventKey(capped[i], i));
  }
  const raw =
    typeof payload.rawTail === "string"
      ? payload.rawTail
      : typeof payload.rawText === "string"
        ? payload.rawText
        : "";
  return {
    file: String(payload.file || state.file || ""),
    offset: Number.isFinite(offset) ? offset : 0,
    events: capped,
    rawText: capRawText(raw),
    sequenceGap: false,
    awaitingSnapshot: false,
    _seenKeys: seen,
  };
}

export function resetLogState(
  state: LogState,
  payload: { file?: string } = {},
) {
  const next = createLogState(payload.file || state.file || "");
  next.awaitingSnapshot = true;
  return next;
}

export function applyAppend(
  state: LogState,
  payload: {
    file?: string;
    fromOffset?: number;
    nextOffset?: number;
    bytes?: number;
    events?: RawEvent[];
    rawChunk?: string;
    reset?: boolean;
  },
) {
  if (payload.reset === true) return resetLogState(state, payload);
  const nextOffset = Number(payload.nextOffset ?? payload.bytes);
  if (!Number.isFinite(nextOffset) || nextOffset <= state.offset) return state;
  const file = String(payload.file || state.file || "");
  const fromOffset = Number(payload.fromOffset ?? state.offset);
  if (
    (state.file && file && state.file !== file) ||
    fromOffset !== state.offset
  ) {
    return { ...state, file, sequenceGap: true };
  }

  // O(K) incremental deduplication instead of O(E) full-array re-scan!
  let seen = state._seenKeys;
  if (!seen) {
    seen = new Set<string>();
    for (let i = 0; i < state.events.length; i += 1) {
      seen.add(eventKey(state.events[i], i));
    }
  }
  const incoming = Array.isArray(payload.events) ? payload.events : [];
  const baseIdx = state.events.length;
  const fresh: RawEvent[] = [];
  for (let i = 0; i < incoming.length; i += 1) {
    const ev = incoming[i];
    const key = eventKey(ev, baseIdx + i);
    if (seen.has(key)) continue;
    seen.add(key);
    fresh.push(ev);
  }

  let nextEvents =
    fresh.length > 0 ? [...state.events, ...fresh] : state.events;
  if (nextEvents.length > MAX_LIVE_EVENTS) {
    nextEvents = nextEvents.slice(-MAX_LIVE_EVENTS);
    seen = new Set<string>();
    for (let i = 0; i < nextEvents.length; i += 1) {
      seen.add(eventKey(nextEvents[i], i));
    }
  }

  const chunk = typeof payload.rawChunk === "string" ? payload.rawChunk : "";
  const nextRawText = chunk
    ? capRawText(state.rawText + chunk)
    : state.rawText;

  return {
    ...state,
    file,
    offset: nextOffset,
    events: nextEvents,
    rawText: nextRawText,
    sequenceGap: false,
    awaitingSnapshot: false,
    _seenKeys: seen,
  };
}

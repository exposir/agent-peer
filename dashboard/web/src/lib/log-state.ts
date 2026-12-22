import type { RawEvent } from "../types";

export interface LogState {
  file: string;
  offset: number;
  events: RawEvent[];
  rawText: string;
  sequenceGap: boolean;
  awaitingSnapshot: boolean;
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

export function dedupeEvents(events: RawEvent[]) {
  const seen = new Set<string>();
  return events.filter((event, index) => {
    const key = eventKey(event, index);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function createLogState(file = ""): LogState {
  return {
    file,
    offset: 0,
    events: [],
    rawText: "",
    sequenceGap: false,
    awaitingSnapshot: false,
  };
}

export function applySnapshot(
  state: LogState,
  payload: Partial<LogState> & { bytes?: number; rawTail?: string },
) {
  const offset = Math.max(0, Number(payload.offset ?? payload.bytes ?? 0));
  return {
    file: String(payload.file || state.file || ""),
    offset: Number.isFinite(offset) ? offset : 0,
    events: dedupeEvents(Array.isArray(payload.events) ? payload.events : []),
    rawText:
      typeof payload.rawTail === "string"
        ? payload.rawTail
        : typeof payload.rawText === "string"
          ? payload.rawText
          : "",
    sequenceGap: false,
    awaitingSnapshot: false,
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
  return {
    ...state,
    file,
    offset: nextOffset,
    events: dedupeEvents([
      ...state.events,
      ...(Array.isArray(payload.events) ? payload.events : []),
    ]),
    rawText:
      state.rawText +
      (typeof payload.rawChunk === "string" ? payload.rawChunk : ""),
    sequenceGap: false,
    awaitingSnapshot: false,
  };
}

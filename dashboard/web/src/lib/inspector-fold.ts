// [INPUT]: 依赖 ../types 的 RawEvent 与 Turn
// [OUTPUT]: 导出 defaultTurnExpansion、reconcileTurnExpansion、summarizeTurn 与 eventDetailMetrics 长日志/长轮次折叠度量器
// [POS]: dashboard/web/src/lib 的详情折叠降噪纯函数层，默认展开最近两轮并对超长工具输出按行数字数自动折叠
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import type { RawEvent, Turn } from "../types";

export interface TextMetrics {
  lines: number;
  chars: number;
}

export interface EventDetailMetrics extends TextMetrics {
  long: boolean;
}

export function turnExpansionKey(turn: Pick<Turn, "index">): string {
  return String(turn.index);
}

export function defaultTurnExpansion(
  turns: readonly Pick<Turn, "index">[],
): Record<string, boolean> {
  const firstExpanded = turns.length > 2 ? turns.length - 2 : 0;
  return Object.fromEntries(
    turns.map((turn, index) => [
      turnExpansionKey(turn),
      index >= firstExpanded,
    ]),
  );
}

export function reconcileTurnExpansion(
  turns: readonly Pick<Turn, "index">[],
  current: Record<string, boolean>,
): Record<string, boolean> {
  const validKeys = new Set(turns.map(turnExpansionKey));
  const next: Record<string, boolean> = {};
  let changed = Object.keys(current).some((key) => !validKeys.has(key));

  for (const turn of turns) {
    const key = turnExpansionKey(turn);
    if (Object.hasOwn(current, key)) {
      next[key] = current[key];
    } else {
      next[key] = true;
      changed = true;
    }
  }

  return changed ? next : current;
}

export function textMetrics(text: string): TextMetrics {
  const normalized = text.replace(/\r\n?/g, "\n");
  return {
    lines: normalized ? normalized.split("\n").length : 0,
    chars: [...normalized.replace(/\s+/g, "")].length,
  };
}

function stripMarkdownPrefixes(line: string): string {
  let value = line.trim();
  while (value) {
    const next = value
      .replace(/^#{1,6}\s*/, "")
      .replace(/^>\s*/, "")
      .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
      .trim();
    if (next === value) break;
    value = next;
  }
  return value;
}

function stripInlineMarkdown(line: string): string {
  return line
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/(`{1,3}|[*_~]{1,3})(.*?)(\1)/g, "$2")
    .replace(/\s+/g, " ")
    .trim();
}

export function summarizeTurn(body: string): string {
  for (const line of body.replace(/\r\n?/g, "\n").split("\n")) {
    const stripped = stripMarkdownPrefixes(line);
    if (!stripped || /^(?:-{3,}|={3,})$/.test(stripped)) continue;
    const preview = stripInlineMarkdown(stripped);
    if (preview) return preview;
  }
  return "";
}

export function eventDetailMetrics(detail: string | undefined): EventDetailMetrics {
  const metrics = textMetrics(detail || "");
  return {
    ...metrics,
    long: metrics.lines > 4 || (detail?.length ?? 0) > 240,
  };
}

export function eventExpansionKey(event: RawEvent, index: number): string {
  if (event.seq !== null && event.seq !== undefined) {
    return String(event.seq);
  }
  return `${event.kind || "event"}-${index}`;
}

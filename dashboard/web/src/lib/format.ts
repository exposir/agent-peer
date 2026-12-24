// [INPUT]: 依赖 ../../../src/formatters.mjs 共享时间字节格式化器与 ../types 状态枚举
// [OUTPUT]: 重导出基础格式化函数，并导出 STATUS_META、topicStatusLabel、topicStatusTone、eventCategory 与 truncateMiddle
// [POS]: dashboard/web/src/lib 的前端文案与语义色调映射中心，精确区分超时（琥珀）、中断、限流与错误（红）
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import type { FailureReason, RunningRound, TopicStatus } from "../types";

export {
  displayValue,
  formatBytes,
  formatDateTime,
  formatDuration,
  formatRelativeTime,
  parseTimestamp,
} from "../../../src/formatters.mjs";

export const STATUS_META: Record<
  TopicStatus,
  { label: string; tone: "neutral" | "green" | "red" | "amber" | "blue" }
> = {
  deadlock: { label: "残留锁", tone: "red" },
  stalled: { label: "卡住", tone: "amber" },
  running: { label: "运行中", tone: "green" },
  failed: { label: "失败", tone: "red" },
  merged: { label: "已合入", tone: "green" },
  unmerged: { label: "待合入代码", tone: "blue" },
  idle: { label: "已完成", tone: "neutral" },
};

export function statusLabel(status: TopicStatus) {
  return STATUS_META[status]?.label || status;
}

export function statusTone(status: TopicStatus) {
  return STATUS_META[status]?.tone || "neutral";
}

export function topicStatusLabel(
  topic: {
    status: TopicStatus;
    failureReason?: FailureReason | null;
    running?: Pick<RunningRound, "phase"> | null;
  } | null | undefined,
): string {
  if (!topic) return statusLabel("idle");
  if (topic.status === "running" && topic.running?.phase === "timeout_tracking") {
    return "超时续追中";
  }
  if (topic.status === "failed") {
    if (topic.failureReason === "timeout") return "超时";
    if (topic.failureReason === "interrupted") return "已中断";
    if (topic.failureReason === "quota") return "限流";
  }
  return statusLabel(topic.status);
}

export function topicStatusTone(
  topic: {
    status: TopicStatus;
    failureReason?: FailureReason | null;
    running?: Pick<RunningRound, "phase"> | null;
  } | null | undefined,
): "neutral" | "green" | "red" | "amber" | "blue" {
  if (!topic) return "neutral";
  if (topic.status === "running" && topic.running?.phase === "timeout_tracking") {
    return "amber";
  }
  if (topic.status === "failed") {
    if (topic.failureReason === "timeout" || topic.failureReason === "quota") {
      return "amber";
    }
    if (topic.failureReason === "interrupted") {
      return "neutral";
    }
  }
  return statusTone(topic.status);
}

export function eventCategory(kind: string) {
  const value = String(kind || "").toLowerCase();
  if (value === "thinking" || value === "reasoning") return "thinking";
  if (value === "tool" || value === "tool_use" || value === "tool_result") {
    return "tool";
  }
  if (value === "text" || value === "agent_message") return "text";
  if (value === "error") return "error";
  return "other";
}

export function truncateMiddle(value: string, max = 42) {
  if (value.length <= max) return value;
  const left = Math.ceil((max - 1) / 2);
  const right = Math.floor((max - 1) / 2);
  return `${value.slice(0, left)}…${value.slice(-right)}`;
}

export function shortModelName(value: string | null | undefined) {
  const text = String(value || "").trim();
  if (!text) return "未配置";
  return text.replace(/^(?:group|codex)\//, "");
}

export function formatModelRoute(
  mainValue: string | null | undefined,
  fallbackValue: string | null | undefined,
) {
  const mainFull = String(mainValue || "").trim();
  const fallbackFull = String(fallbackValue || "").trim();
  const primary = shortModelName(mainFull);
  const fallback = shortModelName(fallbackFull);
  if (!mainFull && !fallbackFull) {
    return {
      primary: "未配置",
      fallback: null,
      label: "未配置",
      fullTitle: "model route not configured",
      same: true,
    };
  }
  if (!fallbackFull || primary === fallback) {
    return {
      primary,
      fallback: null,
      label: primary,
      fullTitle:
        mainFull && fallbackFull ? `${mainFull} → ${fallbackFull}` : mainFull,
      same: Boolean(fallbackFull),
    };
  }
  return {
    primary,
    fallback,
    label: `${primary} → ${fallback}`,
    fullTitle: `${mainFull} → ${fallbackFull}`,
    same: false,
  };
}

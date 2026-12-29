// [INPUT]: 依赖 ../../../src/formatters.mjs 共享字节与时长格式化器及 ../types 状态枚举
// [OUTPUT]: 重导出基础格式化函数，并导出 CST 感知的 parsePeerTimestampMs/parseTimestamp/formatRelativeTime/formatDateTime、STATUS_META、topicStatusLabel、topicStatusTone、eventCategory、truncateMiddle、shortModelName（剥离 group//codex//magpie: 前缀）、formatModelRoute 与 resolveDefaultModelRoute（按 default_agent 别名与 *_model 配置解析默认模型路由）
// [POS]: dashboard/web/src/lib 的前端文案与语义色调映射中心，精确区分超时（琥珀）、中断、限流与错误（红）
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import type { FailureReason, RunningRound, TopicStatus } from "../types";

export {
  displayValue,
  formatBytes,
  formatDuration,
} from "../../../src/formatters.mjs";

const PEER_TS_RE =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*([A-Za-z]{2,5})?$/;

export function parsePeerTimestampMs(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const text = String(value).trim();
  if (!text) return null;
  const match = PEER_TS_RE.exec(text);
  if (match) {
    const [
      ,
      year,
      month,
      day,
      hour,
      minute,
      second = "0",
      zoneRaw = "",
    ] = match;
    const zone = zoneRaw.toUpperCase();
    if (zone === "CST" || zone === "UTC" || zone === "GMT") {
      const base = Date.UTC(
        Number(year),
        Number(month) - 1,
        Number(day),
        Number(hour),
        Number(minute),
        Number(second),
      );
      return zone === "CST" ? base - 8 * 3600 * 1000 : base;
    }
    if (!zone) {
      return new Date(
        Number(year),
        Number(month) - 1,
        Number(day),
        Number(hour),
        Number(minute),
        Number(second),
      ).getTime();
    }
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseTimestamp(value: unknown): Date | null {
  const ms = parsePeerTimestampMs(value);
  return ms === null ? null : new Date(ms);
}

export function formatRelativeTime(
  value: unknown,
  now: number | string | Date = Date.now(),
): string {
  const date = parseTimestamp(value);
  if (!date) {
    if (value === null || value === undefined || value === "") return "—";
    return String(value);
  }
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  if (!Number.isFinite(nowMs)) return "—";
  const seconds = Math.max(0, Math.floor((nowMs - date.getTime()) / 1000));
  if (seconds < 10) return "刚刚";
  if (seconds < 60) return `${seconds}s 前`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m 前`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h 前`;
  return `${Math.floor(seconds / 86400)}d 前`;
}

export function formatDateTime(value: unknown): string {
  const date = parseTimestamp(value);
  if (!date) {
    if (value === null || value === undefined || value === "") return "—";
    return String(value);
  }
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(date);
}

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
  return text.replace(/^(?:group\/|codex\/|magpie:)+/, "");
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

const AGENT_ALIASES: Record<string, string> = {
  agy: "agy",
  antigravity: "agy",
  "agy-cli": "agy",
  claude: "claude",
  "claude-code": "claude",
  codex: "codex",
  "codex-cli": "codex",
  qoder: "qoder",
  qodercli: "qoder",
  dst: "dst",
  dsh: "dst",
  opencode: "opencode",
  oc: "opencode",
  pi: "pi",
};

function normalizeAgentKey(value: unknown): string | null {
  const key = String(value ?? "").trim().toLowerCase();
  if (!key) return null;
  return AGENT_ALIASES[key] || key;
}

function configuredModelEntries(
  config: Record<string, string> | null | undefined,
): Array<readonly [string, string]> {
  if (!config) return [];
  return Object.entries(config)
    .map(([key, value]) => [key, String(value ?? "").trim()] as const)
    .filter(([key, value]) => value.length > 0 && key.endsWith("_model"));
}

function withConfiguredModelEntries(
  routeTitle: string,
  entries: ReadonlyArray<readonly [string, string]>,
) {
  if (entries.length === 0) return routeTitle;
  const lines = entries.map(([key, value]) => `${key}: ${value}`);
  return `${routeTitle}\n已配置模型：\n${lines.join("\n")}`;
}

export function resolveDefaultModelRoute(
  config: Record<string, string> | null | undefined,
) {
  const entries = configuredModelEntries(config);
  const explicitAgent = normalizeAgentKey(config?.default_agent);
  if (explicitAgent) {
    const mainFull = String(config?.[`${explicitAgent}_model`] ?? "").trim();
    const fallbackFull =
      explicitAgent === "codex"
        ? String(config?.codex_fallback_model ?? "").trim()
        : "";
    const route = formatModelRoute(mainFull, fallbackFull);
    const routeTitle = mainFull
      ? `默认路由：${explicitAgent} · ${mainFull}${fallbackFull ? ` → ${fallbackFull}` : ""}`
      : fallbackFull
        ? `默认路由：${explicitAgent} → ${fallbackFull}`
        : `默认路由：${explicitAgent}（未配置 ${explicitAgent}_model）`;
    return {
      agent: explicitAgent,
      primary: route.primary,
      fallback: route.fallback,
      label: mainFull ? `${explicitAgent} · ${route.label}` : explicitAgent,
      fullTitle: withConfiguredModelEntries(routeTitle, entries),
      same: route.same,
    };
  }

  const codexMain = String(config?.codex_model ?? "").trim();
  if (codexMain) {
    const route = formatModelRoute(codexMain, config?.codex_fallback_model);
    return {
      agent: "codex",
      ...route,
      fullTitle: withConfiguredModelEntries(`默认路由：${route.fullTitle}`, entries),
    };
  }

  const firstModel = entries.find(
    ([key]) => !key.endsWith("_fallback_model"),
  );
  if (firstModel) {
    const [key, value] = firstModel;
    const route = formatModelRoute(value, "");
    return {
      agent: normalizeAgentKey(key.slice(0, -"_model".length)),
      ...route,
      fullTitle: withConfiguredModelEntries(`默认路由：${route.fullTitle}`, entries),
    };
  }

  const emptyRoute = formatModelRoute("", "");
  return {
    agent: null,
    ...emptyRoute,
    fullTitle: withConfiguredModelEntries(emptyRoute.fullTitle, entries),
  };
}

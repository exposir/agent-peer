// [INPUT]: 依赖浏览器原生 fetch 与 ../types 全部接口响应类型
// [OUTPUT]: 导出 ApiError、OPS_HEADERS（CSRF 防护头）及概览（含 force 核验参数）、详情、编排、原始日志、带 X-Requested-With 头的 AI 摘要预取与交互控制面/运维 POST 全部请求函数
// [POS]: dashboard/web/src/lib 的唯一后端通信客户端封装，统一收口端点路径、错误码解析与全量 POST 安全请求头
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import type {
  ClearDeadlockResult,
  ClearDeadlocksResult,
  OpsResult,
  OrchestrationPayload,
  Overview,
  RawPayload,
  TopicDetail,
} from "../types";

const JSON_HEADERS = { Accept: "application/json" };
export const OPS_HEADERS = {
  "Content-Type": "application/json",
  "X-Requested-With": "peer-dashboard",
  "X-Peer-Dashboard-Op": "1",
} as const;

export class ApiError extends Error {
  status: number;
  code: string;

  constructor(status: number, message: string, code = "REQUEST_ERROR") {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

async function requestJson<T>(
  url: string,
  options: RequestInit = {},
): Promise<T> {
  const response = await fetch(url, {
    ...options,
    headers: {
      ...JSON_HEADERS,
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
  });
  const contentType = response.headers.get("content-type") || "";
  const payload = contentType.includes("application/json")
    ? await response.json()
    : { output: await response.text() };
  if (!response.ok) {
    throw new ApiError(
      response.status,
      payload?.error || payload?.message || payload?.output || response.statusText,
      payload?.code,
    );
  }
  return payload as T;
}

export function fetchOverview(
  signal?: AbortSignal,
  options: { force?: boolean } = {},
) {
  const path = options.force ? "/api/overview?force=1" : "/api/overview";
  return requestJson<Overview>(path, { signal });
}

export function fetchTopic(name: string, signal?: AbortSignal) {
  return requestJson<TopicDetail>(`/api/topics/${encodeURIComponent(name)}`, {
    signal,
  });
}

export function fetchOrchestration(topic: string, signal?: AbortSignal) {
  return requestJson<OrchestrationPayload>(
    `/api/topics/${encodeURIComponent(topic)}/orchestration`,
    { signal },
  );
}

export function fetchLatestEvent(
  topic: string,
  file: string,
  signal?: AbortSignal,
) {
  return fetchRaw(topic, file, 1, signal);
}

export function fetchRaw(
  topic: string,
  file: string,
  limit = 400,
  signal?: AbortSignal,
) {
  const query = new URLSearchParams({
    mode: "parsed",
    limit: String(Math.max(0, Math.min(5000, limit))),
  });
  return requestJson<RawPayload>(
    `/api/topics/${encodeURIComponent(topic)}/raw/${encodeURIComponent(file)}?${query}`,
    { signal },
  );
}

export function previewGc() {
  return requestJson<OpsResult>("/api/ops/gc", {
    headers: {
      "X-Requested-With": "peer-dashboard",
      "X-Peer-Dashboard-Op": "1",
    },
  });
}

export function executeGc() {
  return requestJson<OpsResult>("/api/ops/gc", {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({ confirm: true }),
  });
}

export function stopRound(topic: string) {
  return requestJson<OpsResult>("/api/ops/stop-round", {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({ topic }),
  });
}

export function killChild(topic: string, pid: number) {
  return requestJson<OpsResult>("/api/ops/kill-child", {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({ topic, pid }),
  });
}

export function clearDeadlock(topic: string) {
  return requestJson<ClearDeadlockResult>("/api/ops/clear-deadlock", {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({ topic }),
  });
}

export function clearDeadlocks(topics: string[]) {
  return requestJson<ClearDeadlocksResult>("/api/ops/clear-deadlock", {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({ topics }),
  });
}

export interface AskTopicResult extends OpsResult {
  topic: string;
  queued?: boolean;
  completedImmediately?: boolean;
}

export function sendTopicMessage(
  topic: string,
  options: { message: string; model?: string; wait?: boolean },
) {
  return requestJson<AskTopicResult>("/api/ops/ask", {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({
      topic,
      message: options.message,
      model: options.model,
      wait: Boolean(options.wait),
    }),
  });
}

export function mergeTopicBranch(
  topic: string,
  options: { unmerged?: boolean; land?: boolean; cleanup?: boolean } = {},
) {
  return requestJson<OpsResult & { topic: string; unmerged?: boolean }>(
    "/api/ops/merge",
    {
      method: "POST",
      headers: OPS_HEADERS,
      body: JSON.stringify({
        topic,
        unmerged: Boolean(options.unmerged),
        land: Boolean(options.land),
        cleanup: Boolean(options.cleanup),
      }),
    },
  );
}

export function dropTopicBranch(topic: string, force = false) {
  return requestJson<OpsResult & { topic: string }>("/api/ops/drop", {
    method: "POST",
    headers: OPS_HEADERS,
    body: JSON.stringify({ topic, force }),
  });
}

export function ensureTopicSummaries(topics: string[], force = false) {
  return requestJson<{ ok: boolean; enabled: boolean; queued: string[] }>(
    "/api/summaries/ensure",
    {
      method: "POST",
      headers: { "X-Requested-With": "peer-dashboard" },
      body: JSON.stringify({ topics, force }),
    },
  );
}

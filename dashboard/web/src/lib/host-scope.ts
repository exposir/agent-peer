// [INPUT]: 依赖 ../types 的 ScopeState 与 TopicSummary
// [OUTPUT]: 导出 buildScopeLookup 与 resolveTopicHost，从作用域映射、worktree 路径识别宿主主会话（Claude/Codex/AGY/Ensemble 等）
// [POS]: dashboard/web/src/lib 的宿主 Agent 归属推断器，驱动 Canvas 宿主簇合成与 Inspector 宿主来源展示
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import type { ScopeState, TopicSummary } from "../types";

const ENSEMBLE_WT_RE = /\/\.ensemble\/worktrees\/([^/]+)$/;
const UUID_PREFIX_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-/i;

export interface HostCoordinatorSpec {
  key: string;
  hostAgent: string;
  label: string;
  shortLabel: string;
  repoLabel: string | null;
}

export function buildScopeLookup(
  scopes?: readonly ScopeState[],
): Map<string, string> {
  const map = new Map<string, string>();
  if (!scopes) return map;
  for (const sc of scopes) {
    if (!sc?.scope || sc.scope === "default") continue;
    if (sc.scope.startsWith("ensemble-run_")) continue;
    for (const name of sc.topics || []) {
      if (name && !map.has(name)) map.set(name, sc.scope);
    }
    for (const name of Object.values(sc.current || {})) {
      if (name && !map.has(name)) map.set(name, sc.scope);
    }
  }
  return map;
}

export function formatHostCoordinator(scope: string): {
  hostAgent: string;
  label: string;
  shortLabel: string;
} {
  const dash = scope.indexOf("-");
  if (dash > 0) {
    const prefix = scope.slice(0, dash);
    const rest = scope.slice(dash + 1);
    if (
      ["agy", "codex", "claude", "qoder", "dst", "pi", "opencode"].includes(
        prefix,
      )
    ) {
      const short = rest.length > 8 ? rest.slice(0, 8) : rest;
      return {
        hostAgent: prefix,
        label: `主 Agent · ${prefix} (${short})`,
        shortLabel: `${prefix} (${short})`,
      };
    }
  }
  if (UUID_PREFIX_RE.test(scope)) {
    const short = scope.slice(0, 8);
    return {
      hostAgent: "claude",
      label: `主 Agent · claude (${short})`,
      shortLabel: `claude (${short})`,
    };
  }
  const short = scope.length > 14 ? scope.slice(0, 14) : scope;
  return {
    hostAgent: "host",
    label: `主 Agent · ${short}`,
    shortLabel: short,
  };
}

export function resolveTopicHost(
  topic: TopicSummary,
  scopeOfTopic: Map<string, string>,
): HostCoordinatorSpec | null {
  const scope = scopeOfTopic.get(topic.name);
  if (scope) {
    const ws = (topic.cwd || topic.repoName || "").replace(/[\\/]+$/, "");
    const { hostAgent, label, shortLabel } = formatHostCoordinator(scope);
    return {
      key: `scope:${scope}::${ws}`,
      hostAgent,
      label,
      shortLabel,
      repoLabel: topic.repoName || null,
    };
  }
  if (topic.name.startsWith("ens-run_") && topic.cwd) {
    const match = ENSEMBLE_WT_RE.exec(topic.cwd.replace(/[\\/]+$/, ""));
    if (match) {
      const runId = match[1];
      return {
        key: `ensemble:${runId}`,
        hostAgent: "ensemble",
        label: `Ensemble · ${runId}`,
        shortLabel: `ensemble · ${runId}`,
        repoLabel: runId,
      };
    }
  }
  return null;
}

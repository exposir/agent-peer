// [INPUT]: 依赖 node:fs/promises、node:os、node:path 标准库
// [OUTPUT]: 导出话题/日志名校验、PeerStoreError、Ensemble 托管话题与作用域唯一真源判定谓词、KV/State/Usage/Transcript/Plan/Timestamp 解析器、压缩日志基名助手与磁盘容错读取辅助
// [POS]: dashboard/src 的纯函数解析与基础常量层，无有状态依赖，供全部存储与编排子模块复用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const DEFAULT_PEER_HOME = path.join(os.homedir(), ".peer");
export const STALLED_THRESHOLD_SEC = 300;
export const DEADLOCK_GRACE_SEC = 60;
export const RAW_TAIL_CHARS = 64 * 1024;

export const TOPIC_RE = /^[A-Za-z0-9._-]+$/;
export const LOG_RE = /^\d+-[A-Za-z0-9._-]+\.log(?:\.gz)?$/;
export const ANSI_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]/g;
export const PEER_STATES = new Set(["waiting", "needs_you", "verified", "merged", "closed"]);
export const ENSEMBLE_TOPIC_PREFIX = "ens-run_";
export const ENSEMBLE_SCOPE_PREFIXES = Object.freeze([
  "ensemble-run_",
  "ensemble-",
]);
export const ENSEMBLE_WORKTREE_MARKER = "/.ensemble/worktrees/";

// Single source of truth for Agent Ensemble managed objects. Every dashboard
// scan, aggregation, cache, route and control-plane path consults these so
// mirrored /peer topics and scopes never surface in the pure peer dashboard.
export function isEnsembleManagedTopicName(name) {
  return typeof name === "string" && name.startsWith(ENSEMBLE_TOPIC_PREFIX);
}

export function isEnsembleManagedCwd(cwd) {
  if (typeof cwd !== "string" || !cwd.trim()) return false;
  return cwd.replace(/\\/g, "/").includes(ENSEMBLE_WORKTREE_MARKER);
}

export function isEnsembleManagedScope(scope) {
  return (
    typeof scope === "string" &&
    ENSEMBLE_SCOPE_PREFIXES.some((prefix) => scope.startsWith(prefix))
  );
}

export function isEnsembleManagedTopic(name, cwd = null) {
  return isEnsembleManagedTopicName(name) || isEnsembleManagedCwd(cwd);
}

export function stripGzipSuffix(name) {
  const text = String(name ?? "");
  return text.endsWith(".gz") ? text.slice(0, -3) : text;
}

export class PeerStoreError extends Error {
  constructor(message, statusCode = 500, code = "PEER_STORE_ERROR") {
    super(message);
    this.name = "PeerStoreError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function validTopicName(value) {
  return (
    typeof value === "string" &&
    TOPIC_RE.test(value) &&
    value !== "." &&
    value !== ".."
  );
}

export function validRawFileName(value) {
  return (
    typeof value === "string" &&
    TOPIC_RE.test(value) &&
    value !== "." &&
    value !== ".."
  );
}

export function assertTopicName(value) {
  if (!validTopicName(value)) {
    throw new PeerStoreError("invalid topic name", 400, "INVALID_TOPIC");
  }
}

export function assertRawFileName(value) {
  if (!validRawFileName(value)) {
    throw new PeerStoreError("invalid raw file name", 400, "INVALID_FILE");
  }
}

export function integerOrNull(value) {
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) return null;
  const number = Number(text);
  return Number.isInteger(number) && number > 0 ? number : null;
}

export function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function trimOrNull(value) {
  const text = String(value ?? "").trim();
  return text || null;
}

export function nonEmptyLines(value) {
  return String(value ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function parseKeyValue(text) {
  const values = {};
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    const index = line.indexOf("=");
    if (index < 0) continue;
    values[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return values;
}

export function parseStateJson(text) {
  const raw = trimOrNull(text);
  if (!raw) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return parsed;
}

function usageNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function makeUsageSummary({
  turns = 0,
  inputTokens = 0,
  outputTokens = 0,
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
  costUsd = 0,
  durationMs = 0,
} = {}) {
  return {
    turns: Math.max(0, Math.trunc(usageNumber(turns))),
    inputTokens: usageNumber(inputTokens),
    outputTokens: usageNumber(outputTokens),
    cacheReadTokens: usageNumber(cacheReadTokens),
    cacheWriteTokens: usageNumber(cacheWriteTokens),
    totalTokens: usageNumber(inputTokens) + usageNumber(outputTokens),
    costUsd: Math.round(usageNumber(costUsd) * 1e6) / 1e6,
    durationMs: usageNumber(durationMs),
  };
}

// Mirrors store.ReadUsageSummary: one JSON object per line; bad lines are skipped.
export function parseLatestUsageModel(text) {
  if (!text) return null;
  const lines = String(text).split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (typeof obj?.model === "string" && obj.model.trim()) {
        return obj.model.trim();
      }
    } catch {
      // skip corrupt line
    }
  }
  return null;
}

export function parseUsageJsonl(text) {
  const sum = {
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    durationMs: 0,
  };
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const raw = line.trim();
    if (!raw) continue;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    sum.turns += 1;
    sum.inputTokens += usageNumber(parsed.input_tokens);
    sum.outputTokens += usageNumber(parsed.output_tokens);
    sum.cacheReadTokens += usageNumber(parsed.cache_read_tokens);
    sum.cacheWriteTokens += usageNumber(parsed.cache_write_tokens);
    sum.costUsd += usageNumber(parsed.cost_usd);
    sum.durationMs += usageNumber(parsed.duration_ms);
  }
  if (sum.turns === 0) return null;
  return makeUsageSummary(sum);
}

export function parseStateUsage(usage) {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return null;
  const summary = makeUsageSummary({
    turns: usage.turns,
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheReadTokens: usage.cache_read_tokens,
    cacheWriteTokens: usage.cache_write_tokens,
    costUsd: usage.cost_usd,
    durationMs: usage.duration_ms,
  });
  return summary.turns > 0 ? summary : null;
}

export function aggregateUsage(topics) {
  let found = false;
  const sum = {
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    durationMs: 0,
  };
  for (const topic of topics) {
    const usage = topic.usage;
    if (!usage) continue;
    found = true;
    sum.turns += usageNumber(usage.turns);
    sum.inputTokens += usageNumber(usage.inputTokens);
    sum.outputTokens += usageNumber(usage.outputTokens);
    sum.cacheReadTokens += usageNumber(usage.cacheReadTokens);
    sum.cacheWriteTokens += usageNumber(usage.cacheWriteTokens);
    sum.costUsd += usageNumber(usage.costUsd);
    sum.durationMs += usageNumber(usage.durationMs);
  }
  return found ? makeUsageSummary(sum) : null;
}

export async function readText(filePath) {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return "";
    throw error;
  }
}

export async function statOrNull(filePath) {
  try {
    return await fs.stat(filePath);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

export async function readdirOrEmpty(filePath) {
  try {
    return await fs.readdir(filePath, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
    throw error;
  }
}

export function isoOrNull(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}


export function parseTranscript(markdown) {
  const lines = String(markdown ?? "").split(/\r?\n/);
  const turns = [];
  let current = null;

  const finish = () => {
    if (!current) return;
    while (current.bodyLines.length && !current.bodyLines[0].trim()) {
      current.bodyLines.shift();
    }
    while (current.bodyLines.length && !current.bodyLines.at(-1).trim()) {
      current.bodyLines.pop();
    }
    turns.push({
      index: turns.length + 1,
      timestamp: current.timestamp,
      who: current.who,
      body: current.bodyLines.join("\n"),
    });
    current = null;
  };

  for (const line of lines) {
    const header = line.match(/^##\s+(.+?)\s+·\s+(.+?)\s*$/);
    if (header) {
      finish();
      current = {
        timestamp: header[1],
        who: header[2],
        bodyLines: [],
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith("> ")) current.bodyLines.push(line.slice(2));
    else if (line === ">") current.bodyLines.push("");
    else current.bodyLines.push(line);
  }
  finish();
  return turns;
}

function splitTableRow(line) {
  const text = String(line).trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells = [];
  let cell = "";
  let escaped = false;
  for (const char of text) {
    if (escaped) {
      cell += char;
      escaped = false;
    } else if (char === "\\") {
      escaped = true;
    } else if (char === "|") {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += char;
    }
  }
  cells.push(cell.trim());
  return cells;
}

function isTableSeparator(line) {
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function normalizeHeader(value) {
  return String(value)
    .toLowerCase()
    .replace(/[`*_]/g, "")
    .replace(/\s+/g, "")
    .trim();
}

function findColumn(headers, aliases) {
  return headers.findIndex((header) => aliases.includes(normalizeHeader(header)));
}

export function parsePlanMarkdown(markdown) {
  const raw = markdown == null ? null : String(markdown);
  if (!raw) return { raw, nodes: [], decisions: [] };

  const lines = raw.split(/\r?\n/);
  const nodes = [];
  const decisions = [];
  let inDecisions = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^#{1,6}\s+/.test(line)) {
      inDecisions = /决策|decisions?/i.test(line);
      continue;
    }

    if (inDecisions) {
      if (!line.trim() || /^\|/.test(line)) continue;
      const decision = line
        .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
        .trim();
      if (decision) decisions.push(decision);
    }

    if (
      line.includes("|") &&
      index + 1 < lines.length &&
      isTableSeparator(lines[index + 1])
    ) {
      const headers = splitTableRow(line);
      const positions = {
        node: findColumn(headers, ["node", "节点", "任务节点"]),
        task: findColumn(headers, [
          "task",
          "做什么",
          "任务",
          "工作内容",
          "职责",
          "role",
        ]),
        agent: findColumn(headers, ["agent", "代理", "执行者"]),
        deps: findColumn(headers, ["deps", "depends", "dependencies", "依赖"]),
        rw: findColumn(headers, ["rw", "读写", "权限"]),
        status: findColumn(headers, ["status", "状态"]),
      };

      index += 2;
      while (index < lines.length && lines[index].includes("|")) {
        const cells = splitTableRow(lines[index]);
        if (!cells.some(Boolean)) break;
        const pick = (key, fallback) => {
          const position = positions[key];
          return cells[position >= 0 ? position : fallback] || "";
        };
        nodes.push({
          node: pick("node", 0),
          task: pick("task", 1),
          agent: pick("agent", 2),
          deps: pick("deps", 3),
          rw: pick("rw", 4),
          status: pick("status", 5),
        });
        index += 1;
      }
      index -= 1;
    }
  }

  return { raw, nodes, decisions };
}

export function sortLogNames(names) {
  return [...names].sort((left, right) => {
    const leftNumber = Number.parseInt(left, 10);
    const rightNumber = Number.parseInt(right, 10);
    if (leftNumber !== rightNumber) return leftNumber - rightNumber;
    return left.localeCompare(right);
  });
}


export function parseTimestampMs(value) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  const match = text.match(
    /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*([A-Za-z]{2,5})?$/,
  );
  if (match) {
    const [, year, month, day, hour, minute, second = "0", zoneRaw = ""] = match;
    const zone = zoneRaw.toUpperCase();
    const base = Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
      Number(second),
    );
    if (zone === "CST") return base - 8 * 3600 * 1000;
    if (zone === "UTC" || zone === "GMT") return base;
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

export function compactPreview(text, limit = 120) {
  const oneLine = String(text ?? "").replace(/\s+/g, " ").trim();
  if (oneLine.length <= limit) return oneLine;
  return `${oneLine.slice(0, Math.max(1, limit - 1))}…`;
}

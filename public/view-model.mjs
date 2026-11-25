export const STATUS_PRIORITY = Object.freeze({
  deadlock: 0,
  stalled: 1,
  running: 2,
  failed: 3,
  merged: 4,
  unmerged: 5,
  idle: 6,
});

export const STATUS_LABELS = Object.freeze({
  deadlock: "死锁",
  stalled: "卡住",
  running: "运行中",
  failed: "失败",
  merged: "已合并",
  unmerged: "未合并",
  idle: "空闲",
});

export const STATUS_TONES = Object.freeze({
  deadlock: "danger",
  stalled: "warning",
  running: "live",
  failed: "danger",
  merged: "positive",
  unmerged: "info",
  idle: "neutral",
});

export const TOPIC_FILTERS = Object.freeze([
  { id: "all", label: "全部" },
  { id: "running", label: "运行中" },
  { id: "unmerged", label: "未合并" },
  { id: "fallback", label: "兜底降级" },
  { id: "abnormal", label: "异常" },
]);

export const EVENT_FILTERS = Object.freeze([
  { id: "all", label: "全部" },
  { id: "thinking", label: "Thinking" },
  { id: "tool", label: "Tool" },
  { id: "text", label: "Text" },
  { id: "error", label: "Error" },
]);

export const UNKNOWN_REPO = "__unknown_repo__";

const STATUS_FALLBACK_ORDER = 99;
const ACTIVE_STATUSES = new Set(["running", "stalled"]);
const ABNORMAL_STATUSES = new Set(["deadlock", "stalled", "failed"]);

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function firstFinite(values, fallback = 0) {
  for (const value of values) {
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  return fallback;
}

function eventKey(event, index = 0) {
  if (event?.seq !== null && event?.seq !== undefined) {
    return `seq:${String(event.seq)}`;
  }
  return [
    "event",
    index,
    event?.kind ?? "",
    event?.title ?? "",
    event?.detail ?? "",
  ].join("\u0000");
}

export function statusPriority(status) {
  return STATUS_PRIORITY[status] ?? STATUS_FALLBACK_ORDER;
}

export function statusLabel(status) {
  return STATUS_LABELS[status] ?? displayValue(status, "未知");
}

export function statusTone(status) {
  return STATUS_TONES[status] ?? "neutral";
}

export function displayValue(value, fallback = "未记录") {
  if (value === null || value === undefined) return fallback;
  const text = String(value).trim();
  return text || fallback;
}

export function formatTopicIdentity(topic = {}) {
  return {
    agent: displayValue(topic.agent, "agent 未记录"),
    session: displayValue(topic.session, "未记录"),
    cwd: displayValue(topic.cwd, "未记录"),
    created: displayValue(topic.created, "未记录"),
    repoName: displayValue(topic.repoName, "repo 未记录"),
    metaHint: topic.metaMissing ? "meta 缺失 · 首轮可无" : null,
  };
}

export function formatDuration(value) {
  if (value === null || value === undefined || value === "") return "—";
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(Math.floor(seconds % 60)).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
  const days = Math.floor(hours / 24);
  return `${days}d ${String(hours % 24).padStart(2, "0")}h`;
}

export function formatBytes(value) {
  if (value === null || value === undefined || value === "") return "—";
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${Math.floor(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let amount = bytes / 1024;
  let unit = units[0];
  for (let index = 1; index < units.length && amount >= 1024; index += 1) {
    amount /= 1024;
    unit = units[index];
  }
  return `${amount >= 10 ? amount.toFixed(0) : amount.toFixed(1)} ${unit}`;
}

export function parseTimestamp(value) {
  if (value === null || value === undefined || value === "") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatRelativeTime(value, now = Date.now()) {
  const date = parseTimestamp(value);
  if (!date) return displayValue(value, "—");
  const seconds = Math.max(0, Math.floor((Number(now) - date.getTime()) / 1000));
  if (seconds < 10) return "刚刚";
  if (seconds < 60) return `${seconds}s 前`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m 前`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h 前`;
  return `${Math.floor(seconds / 86400)}d 前`;
}

export function formatDateTime(value) {
  const date = parseTimestamp(value);
  if (!date) return displayValue(value, "—");
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(date);
}

export function getTopicStats(topics = []) {
  const stats = {
    totalTopics: 0,
    running: 0,
    stalled: 0,
    deadlocks: 0,
    failed: 0,
    merged: 0,
    unmerged: 0,
    idle: 0,
    abnormal: 0,
    quotaFallbackTopics: 0,
    byAgent: {},
  };

  for (const topic of asArray(topics)) {
    stats.totalTopics += 1;
    const status = topic?.status ?? "idle";
    if (status === "running") stats.running += 1;
    if (status === "stalled") stats.stalled += 1;
    if (status === "deadlock") stats.deadlocks += 1;
    if (status === "failed") stats.failed += 1;
    if (status === "merged") stats.merged += 1;
    if (status === "unmerged") stats.unmerged += 1;
    if (status === "idle") stats.idle += 1;
    if (ABNORMAL_STATUSES.has(status)) stats.abnormal += 1;
    if (Number(topic?.quotaFallbackCount) > 0) stats.quotaFallbackTopics += 1;
    const agent = topic?.agent;
    if (agent) stats.byAgent[agent] = (stats.byAgent[agent] ?? 0) + 1;
  }

  return stats;
}

export function getRepoOptions(topics = []) {
  const repos = new Set();
  let hasUnknown = false;
  for (const topic of asArray(topics)) {
    if (topic?.repoName) repos.add(String(topic.repoName));
    else hasUnknown = true;
  }
  const options = [...repos].sort((left, right) => left.localeCompare(right, "zh-CN"));
  if (hasUnknown) options.push(UNKNOWN_REPO);
  return options;
}

export function matchesTopicFilters(topic, filters = {}) {
  const query = String(filters.query ?? "").trim().toLocaleLowerCase();
  if (query) {
    const haystack = [
      topic?.name,
      topic?.agent,
      topic?.repoName,
      topic?.cwd,
      topic?.session,
    ]
      .filter(Boolean)
      .join("\n")
      .toLocaleLowerCase();
    if (!haystack.includes(query)) return false;
  }

  const status = String(filters.status ?? "all");
  if (status === "running" && !ACTIVE_STATUSES.has(topic?.status)) return false;
  if (status === "unmerged" && topic?.status !== "unmerged") return false;
  if (status === "fallback" && Number(topic?.quotaFallbackCount) <= 0) return false;
  if (status === "abnormal" && !ABNORMAL_STATUSES.has(topic?.status)) return false;
  if (!["all", "running", "unmerged", "fallback", "abnormal"].includes(status)) {
    if (topic?.status !== status) return false;
  }

  const repo = String(filters.repo ?? "all");
  if (repo !== "all") {
    if (repo === UNKNOWN_REPO && topic?.repoName) return false;
    if (repo !== UNKNOWN_REPO && topic?.repoName !== repo) return false;
  }
  return true;
}

function toNode(topic) {
  return {
    ...topic,
    branches: asArray(topic?.branches),
    children: [],
  };
}

function breakCycles(parentOf, names) {
  const orderedNames = [...names].sort((left, right) => left.localeCompare(right));
  for (const start of orderedNames) {
    const trail = [];
    let cursor = start;
    while (parentOf.has(cursor)) {
      if (trail.includes(cursor)) {
        const cycle = trail.slice(trail.indexOf(cursor));
        const root = [...cycle].sort((left, right) => left.localeCompare(right))[0];
        parentOf.delete(root);
        break;
      }
      trail.push(cursor);
      cursor = parentOf.get(cursor);
    }
  }
}

export function buildTopicForest(topics = []) {
  const nodes = new Map();
  for (const topic of asArray(topics)) {
    if (!topic?.name || nodes.has(topic.name)) continue;
    nodes.set(topic.name, toNode(topic));
  }

  const parentOf = new Map();
  for (const [name, topic] of nodes) {
    if (topic.parent && topic.parent !== name && nodes.has(topic.parent)) {
      parentOf.set(name, topic.parent);
    }
  }
  for (const [name, topic] of nodes) {
    for (const branch of topic.branches) {
      if (
        branch
        && branch !== name
        && nodes.has(branch)
        && !parentOf.has(branch)
      ) {
        parentOf.set(branch, name);
      }
    }
  }

  breakCycles(parentOf, nodes.keys());

  for (const [name, parent] of parentOf) {
    const child = nodes.get(name);
    const parentNode = nodes.get(parent);
    if (child && parentNode) parentNode.children.push(child);
  }

  return [...nodes.values()].filter((node) => !parentOf.has(node.name));
}

export function filterTopicForest(forest = [], filters = {}) {
  function visit(nodes) {
    const visible = [];
    for (const node of asArray(nodes)) {
      const children = visit(node.children);
      if (matchesTopicFilters(node, filters) || children.length > 0) {
        visible.push({ ...node, children });
      }
    }
    return visible;
  }
  return visit(forest);
}

export function countForestNodes(forest = []) {
  let count = 0;
  for (const node of asArray(forest)) {
    count += 1 + countForestNodes(node.children);
  }
  return count;
}

export function getDefaultTab(topic = {}, detail = {}) {
  const rounds = asArray(detail.rounds);
  if (ACTIVE_STATUSES.has(topic.status) && rounds.some((round) => round?.logFile)) {
    return "live";
  }
  const plan = detail.plan;
  if (topic.hasPlan || plan?.nodes?.length || plan?.raw) return "plan";
  if (topic.running?.children?.length) return "ops";
  return "transcript";
}

export function eventCategory(kind) {
  const value = String(kind ?? "").toLocaleLowerCase();
  if (value === "thinking" || value === "reasoning") return "thinking";
  if (value === "tool" || value === "tool_use" || value === "tool_result") return "tool";
  if (value === "text" || value === "agent_message") return "text";
  if (value === "error") return "error";
  return "other";
}

export function eventKindLabel(kind) {
  const category = eventCategory(kind);
  if (category === "thinking") return "Thinking";
  if (category === "tool") return kind === "tool_result" ? "Tool result" : "Tool";
  if (category === "text") return "Text";
  if (category === "error") return "Error";
  return displayValue(kind, "Raw");
}

export function detailValue(value, fallback = "—") {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "string") return value.trim() || fallback;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function dedupeEvents(events = []) {
  const seen = new Set();
  const merged = [];
  asArray(events).forEach((event, index) => {
    if (!event || typeof event !== "object") return;
    const key = eventKey(event, index);
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(event);
  });
  return merged;
}

export function createLogState(file = "") {
  return {
    file,
    offset: 0,
    events: [],
    rawText: "",
    sequenceGap: false,
    awaitingSnapshot: false,
  };
}

function normaliseEvents(events) {
  return asArray(events).filter((event) => event && typeof event === "object");
}

export function applySnapshot(state, payload = {}) {
  const file = displayValue(payload.file, displayValue(state?.file, ""));
  const offset = Math.max(0, firstFinite([payload.offset, payload.bytes], state?.offset ?? 0));
  return {
    file,
    offset,
    events: dedupeEvents(normaliseEvents(payload.events)),
    rawText: typeof payload.rawTail === "string" ? payload.rawTail : "",
    sequenceGap: false,
    awaitingSnapshot: false,
  };
}

export function resetLogState(state, payload = {}) {
  const next = createLogState(displayValue(payload.file, displayValue(state?.file, "")));
  next.awaitingSnapshot = true;
  return next;
}

export function applyAppend(state, payload = {}) {
  if (payload.reset === true) return resetLogState(state, payload);

  const current = state ?? createLogState();
  const file = displayValue(payload.file, displayValue(current.file, ""));
  const nextOffset = firstFinite([payload.nextOffset, payload.bytes], Number.NaN);
  const fromOffset = firstFinite([payload.fromOffset], current.offset);
  if (!Number.isFinite(nextOffset) || nextOffset <= current.offset) return current;

  if ((current.file && file && current.file !== file) || fromOffset !== current.offset) {
    return { ...current, file, sequenceGap: true };
  }

  const incomingEvents = normaliseEvents(payload.events);
  const events = dedupeEvents([...current.events, ...incomingEvents]);
  return {
    ...current,
    file,
    offset: nextOffset,
    events,
    rawText: current.rawText + (typeof payload.rawChunk === "string" ? payload.rawChunk : ""),
    sequenceGap: false,
    awaitingSnapshot: false,
  };
}

export function applyLogMessage(state, eventName, payload = {}) {
  if (eventName === "snapshot") return applySnapshot(state, payload);
  if (eventName === "append") return applyAppend(state, payload);
  if (eventName === "reset") return resetLogState(state, payload);
  return state;
}

export function filterLogEvents(events = [], filter = "all") {
  if (filter === "all") return asArray(events);
  return asArray(events).filter((event) => eventCategory(event?.kind) === filter);
}

export function getPlanTone(status) {
  const value = String(status ?? "").toLocaleLowerCase();
  if (/完成|done|success|merged|passed/.test(value)) return "done";
  if (/进行|running|active|doing|progress/.test(value)) return "active";
  if (/失败|failed|error|blocked|reject/.test(value)) return "failed";
  return "pending";
}

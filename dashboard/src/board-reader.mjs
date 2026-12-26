// [INPUT]: 依赖 node:fs/promises、node:path 与 Node 内置 node:sqlite（DatabaseSync 只读连接，自动降级 JSONL/JSON）
// [OUTPUT]: 导出 readBoard、readBoardSummaryFast（含 converged 布尔、convergeState 三态、tasks 摘要与 peerLinks 互评边）、parseUsageEntries 与 isConvergePost 黑板/任务池/DAG 依赖读取器
// [POS]: dashboard/src 的黑板存储只读访问层，优先直读 board.db SQLite 并在缺失或损坏时回退镜像文件
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import fs from "node:fs/promises";
import path from "node:path";

const TASK_COUNT_KEYS = ["open", "claimed", "proved", "refuted", "split", "done"];
const SUMMARY_TASK_LIMIT = 48;
const SUMMARY_PEER_LINK_LIMIT = 48;
const SUMMARY_TASK_TITLE_LIMIT = 80;
const SQLITE_TASK_COLUMNS = [
  "id",
  "parent_id",
  "depends_on",
  "title",
  "body",
  "status",
  "owner",
  "result",
  "verify_cmd",
  "verify_cwd",
  "created_at",
  "updated_at",
];

function parseDependsOnField(value) {
  const nums = [];
  const seen = new Set();
  const push = (raw) => {
    const n = integerOrNull(raw);
    if (n !== null && !seen.has(n)) {
      seen.add(n);
      nums.push(n);
    }
  };
  if (Array.isArray(value)) {
    for (const item of value) push(item);
  } else if (typeof value === "string" && value.trim()) {
    for (const part of value.split(",")) push(part);
  }
  nums.sort((a, b) => a - b);
  return nums;
}
const SUMMARY_CACHE = new Map();

function trimOrNull(value) {
  const text = String(value ?? "").trim();
  return text || null;
}

function integerOrNull(value) {
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) return null;
  const number = Number(text);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function usageNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function round6(value) {
  return Math.round(usageNumber(value) * 1e6) / 1e6;
}

async function readText(filePath) {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return "";
    throw error;
  }
}

async function statOrNull(filePath) {
  try {
    return await fs.stat(filePath);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

function parseJsonObject(text) {
  const raw = trimOrNull(text);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

// One usage.jsonl line -> timeline-ready record. Bad lines are skipped, matching
// parseUsageJsonl's tolerance for partially written files.
export function parseUsageEntries(text) {
  const entries = [];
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
    const parsedTurn = Number(parsed.turn);
    const turn =
      Number.isFinite(parsedTurn) && parsedTurn > 0
        ? Math.trunc(parsedTurn)
        : entries.length + 1;
    const inputTokens = usageNumber(parsed.input_tokens);
    const outputTokens = usageNumber(parsed.output_tokens);
    const time = trimOrNull(parsed.time);
    const timeMs = time ? Date.parse(time) : Number.NaN;
    entries.push({
      turn,
      time,
      timeMs: Number.isFinite(timeMs) ? timeMs : null,
      agent: trimOrNull(parsed.agent),
      model: trimOrNull(parsed.model),
      inputTokens,
      outputTokens,
      cacheReadTokens: usageNumber(parsed.cache_read_tokens),
      cacheWriteTokens: usageNumber(parsed.cache_write_tokens),
      totalTokens: inputTokens + outputTokens,
      costUsd: round6(parsed.cost_usd),
      durationMs: usageNumber(parsed.duration_ms),
    });
  }
  return entries;
}

function parseMirrorPosts(text) {
  const entries = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const seq = Number(parsed.seq);
    const entry = {
      seq: Number.isFinite(seq) ? seq : 0,
      time: trimOrNull(parsed.time),
      from: trimOrNull(parsed.from),
      topic: trimOrNull(parsed.topic),
      kind: trimOrNull(parsed.kind),
      text: typeof parsed.text === "string" ? parsed.text : "",
    };
    const replyTo = integerOrNull(parsed.reply_to);
    const taskId = integerOrNull(parsed.task_id);
    const fullLen = integerOrNull(parsed.full_len);
    if (replyTo !== null) entry.replyTo = replyTo;
    if (taskId !== null) entry.taskId = taskId;
    if (fullLen !== null) entry.fullLen = fullLen;
    entries.push(entry);
  }
  entries.sort((left, right) => left.seq - right.seq);
  return entries;
}

function mapMirrorTask(item) {
  const dependsOn = parseDependsOnField(item.depends_on ?? item.dependsOn);
  const task = {
    id: integerOrNull(item.id) ?? 0,
    parentId: integerOrNull(item.parent_id),
    title: typeof item.title === "string" ? item.title : "",
    body: typeof item.body === "string" ? item.body : "",
    status: trimOrNull(item.status) ?? "open",
    owner: trimOrNull(item.owner),
    result: typeof item.result === "string" ? item.result : "",
    verifyCmd: typeof item.verify_cmd === "string" ? item.verify_cmd : "",
    verifyCwd: typeof item.verify_cwd === "string" ? item.verify_cwd : "",
    createdAt: trimOrNull(item.created_at),
    updatedAt: trimOrNull(item.updated_at),
  };
  if (dependsOn.length > 0) task.dependsOn = dependsOn;
  return task;
}

function parseMirrorTasks(text) {
  const parsed = parseJsonObject(text);
  if (!parsed || !Array.isArray(parsed.tasks)) return [];
  return parsed.tasks
    .filter((item) => item && typeof item === "object")
    .map(mapMirrorTask)
    .filter((item) => item.id > 0);
}

function summarizeTask(task) {
  const titleChars = [...task.title];
  const title =
    titleChars.length > SUMMARY_TASK_TITLE_LIMIT
      ? titleChars.slice(0, SUMMARY_TASK_TITLE_LIMIT).join("")
      : task.title;
  return {
    id: task.id,
    parentId: task.parentId ?? null,
    dependsOn: task.dependsOn ?? [],
    title,
    status: task.status,
    owner: task.owner ?? null,
  };
}

function mapSqlitePost(row) {
  const seq = Number(row.seq);
  const text = typeof row.body === "string" ? row.body : "";
  const entry = {
    seq: Number.isFinite(seq) ? seq : 0,
    time: trimOrNull(row.time),
    from: trimOrNull(row.author),
    topic: trimOrNull(row.topic),
    kind: trimOrNull(row.kind),
    text,
  };
  const replyTo = integerOrNull(row.reply_to);
  const taskId = integerOrNull(row.task_id);
  if (replyTo !== null) entry.replyTo = replyTo;
  if (taskId !== null) entry.taskId = taskId;
  entry.fullLen = text.length;
  return entry;
}

function mapSqliteTask(row) {
  const dependsOn = parseDependsOnField(row.depends_on);
  const task = {
    id: integerOrNull(row.id) ?? 0,
    parentId: integerOrNull(row.parent_id),
    title: typeof row.title === "string" ? row.title : "",
    body: typeof row.body === "string" ? row.body : "",
    status: trimOrNull(row.status) ?? "open",
    owner: trimOrNull(row.owner),
    result: typeof row.result === "string" ? row.result : "",
    verifyCmd: typeof row.verify_cmd === "string" ? row.verify_cmd : "",
    verifyCwd: typeof row.verify_cwd === "string" ? row.verify_cwd : "",
    createdAt: trimOrNull(row.created_at),
    updatedAt: trimOrNull(row.updated_at),
  };
  if (dependsOn.length > 0) task.dependsOn = dependsOn;
  return task;
}

export function zeroTaskCounts() {
  const counts = {};
  for (const key of TASK_COUNT_KEYS) counts[key] = 0;
  return counts;
}

export function countTaskStatuses(tasks) {
  const counts = zeroTaskCounts();
  for (const task of tasks) {
    const status = trimOrNull(task?.status) ?? "open";
    counts[status] = (counts[status] || 0) + 1;
  }
  return counts;
}

export function isConvergePost(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (entry.kind === "converge") return true;
  return (
    entry.kind === "announce" &&
    typeof entry.text === "string" &&
    entry.text.includes("[CONVERGE]")
  );
}

function boardHead(posts) {
  let head = 0;
  for (const post of posts) {
    if (post.seq > head) head = post.seq;
  }
  return head;
}

function emptyBoard(source = "none") {
  return { source, head: 0, counts: zeroTaskCounts(), posts: [], tasks: [] };
}

async function loadDatabaseSync() {
  try {
    const sqlite = await import("node:sqlite");
    return typeof sqlite?.DatabaseSync === "function" ? sqlite.DatabaseSync : null;
  } catch {
    return null;
  }
}

function tableColumns(db, table) {
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all();
    return new Set(rows.map((row) => String(row.name)));
  } catch {
    return new Set();
  }
}

async function readBoardFromSqlite(dir) {
  const dbPath = path.join(dir, "board.db");
  const stat = await statOrNull(dbPath);
  if (!stat?.isFile()) return null;
  const DatabaseSync = await loadDatabaseSync();
  if (!DatabaseSync) return null;

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return null;
  }
  try {
    let postRows;
    try {
      postRows = db
        .prepare(
          "SELECT seq, time, author, topic, kind, reply_to, task_id, body FROM posts ORDER BY seq ASC",
        )
        .all();
    } catch {
      return null;
    }
    const posts = postRows.map(mapSqlitePost).sort((left, right) => left.seq - right.seq);

    let tasks = [];
    const columns = tableColumns(db, "tasks");
    if (columns.size > 0) {
      const selected = SQLITE_TASK_COLUMNS.filter((name) => columns.has(name));
      if (selected.length > 0) {
        try {
          const rows = db
            .prepare(`SELECT ${selected.join(", ")} FROM tasks ORDER BY id ASC`)
            .all();
          tasks = rows
            .map(mapSqliteTask)
            .filter((task) => task.id > 0)
            .sort((left, right) => left.id - right.id);
        } catch {
          tasks = [];
        }
      }
    }

    return {
      source: "sqlite",
      head: boardHead(posts),
      counts: countTaskStatuses(tasks),
      posts,
      tasks,
    };
  } finally {
    try {
      db.close();
    } catch {
      // Closing a read-only handle can race with process teardown; nothing to do.
    }
  }
}

async function readBoardFromMirror(dir) {
  const jsonlPath = path.join(dir, "board.jsonl");
  const tasksPath = path.join(dir, "tasks.json");
  const [jsonlStat, tasksStat] = await Promise.all([
    statOrNull(jsonlPath),
    statOrNull(tasksPath),
  ]);
  const hasJsonl = Boolean(jsonlStat?.isFile());
  const hasTasks = Boolean(tasksStat?.isFile());
  if (!hasJsonl && !hasTasks) return emptyBoard("none");

  const [jsonlText, tasksText] = await Promise.all([
    hasJsonl ? readText(jsonlPath) : "",
    hasTasks ? readText(tasksPath) : "",
  ]);
  const posts = parseMirrorPosts(jsonlText);
  const tasks = parseMirrorTasks(tasksText);
  return {
    source: "mirror",
    head: boardHead(posts),
    counts: countTaskStatuses(tasks),
    posts,
    tasks,
  };
}

// Prefer SQLite board.db (full untruncated bodies); fall back to the JSONL/JSON mirrors.
export async function readBoard(dir) {
  const sqlite = await readBoardFromSqlite(dir);
  if (sqlite) return sqlite;
  return readBoardFromMirror(dir);
}

function hasEntry(rootNames, name) {
  if (rootNames instanceof Set) return rootNames.has(name);
  if (Array.isArray(rootNames)) return rootNames.includes(name);
  return false;
}

// Overview-safe rollup: never opens SQLite. Reads only mirror files, cached by path + mtime + size.
export async function readBoardSummaryFast(dir, rootNames) {
  const hasDb = hasEntry(rootNames, "board.db");
  const hasJsonl = hasEntry(rootNames, "board.jsonl");
  const hasTasks = hasEntry(rootNames, "tasks.json");
  if (!hasDb && !hasJsonl && !hasTasks) {
    SUMMARY_CACHE.delete(dir);
    return null;
  }

  const jsonlPath = path.join(dir, "board.jsonl");
  const tasksPath = path.join(dir, "tasks.json");
  const [jsonlStat, tasksStat] = await Promise.all([
    hasJsonl ? statOrNull(jsonlPath) : null,
    hasTasks ? statOrNull(tasksPath) : null,
  ]);
  const signature = [
    hasDb ? "db" : "-",
    jsonlStat?.isFile() ? `${jsonlStat.mtimeMs}:${jsonlStat.size}` : "-",
    tasksStat?.isFile() ? `${tasksStat.mtimeMs}:${tasksStat.size}` : "-",
  ].join("|");

  const cached = SUMMARY_CACHE.get(dir);
  if (cached && cached.signature === signature) return { ...cached.value };

  let posts = 0;
  let convergePost = false;
  const seqTopics = new Map();
  const replies = [];
  if (jsonlStat?.isFile()) {
    const text = await readText(jsonlPath);
    for (const line of text.split(/\r?\n/)) {
      const raw = line.trim();
      if (!raw) continue;
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      posts += 1;
      const seq = integerOrNull(parsed.seq);
      const topic = trimOrNull(parsed.topic);
      if (seq !== null && topic) seqTopics.set(seq, topic);
      const replyTo = integerOrNull(parsed.reply_to);
      if (replyTo !== null) {
        replies.push({
          fromTopic: topic,
          toSeq: replyTo,
          kind: trimOrNull(parsed.kind) ?? "post",
        });
      }
      if (
        parsed.kind === "converge" ||
        (parsed.kind === "announce" &&
          typeof parsed.text === "string" &&
          parsed.text.includes("[CONVERGE]"))
      ) {
        convergePost = true;
      }
    }
  }

  const peerLinkCounts = new Map();
  for (const reply of replies) {
    const toTopic = seqTopics.get(reply.toSeq);
    if (!reply.fromTopic || !toTopic || reply.fromTopic === toTopic) continue;
    const key = `${reply.fromTopic}\u0000${toTopic}\u0000${reply.kind}`;
    const existing = peerLinkCounts.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      peerLinkCounts.set(key, {
        fromTopic: reply.fromTopic,
        toTopic,
        kind: reply.kind,
        count: 1,
      });
    }
  }
  const peerLinks = [...peerLinkCounts.values()]
    .sort(
      (left, right) =>
        right.count - left.count ||
        left.fromTopic.localeCompare(right.fromTopic) ||
        left.toTopic.localeCompare(right.toTopic) ||
        left.kind.localeCompare(right.kind),
    )
    .slice(0, SUMMARY_PEER_LINK_LIMIT);

  let tasks = [];
  if (tasksStat?.isFile()) {
    const parsed = parseJsonObject(await readText(tasksPath));
    if (parsed && Array.isArray(parsed.tasks)) {
      tasks = parsed.tasks.filter((item) => item && typeof item === "object");
    }
  }
  const tasksTotal = tasks.length;
  const tasksDone = tasks.filter((task) => {
    const status = trimOrNull(task.status);
    return status === "done" || status === "proved";
  }).length;
  const taskSummaries = tasks
    .map(mapMirrorTask)
    .filter((task) => task.id > 0)
    .sort((left, right) => left.id - right.id)
    .slice(0, SUMMARY_TASK_LIMIT)
    .map(summarizeTask);
  const converged = convergePost || (tasksTotal > 0 && tasksDone === tasksTotal);
  const convergeState = converged
    ? "converged"
    : tasksTotal > 0
      ? "pending"
      : "none";
  const value = {
    posts,
    tasksTotal,
    tasksDone,
    converged,
    convergeState,
    tasks: taskSummaries,
    peerLinks,
  };
  SUMMARY_CACHE.set(dir, { signature, value });
  return { ...value };
}

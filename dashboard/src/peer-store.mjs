import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import {
  IncrementalLogParser,
  detectAgent,
} from "./log-parser.mjs";

const execFileAsync = promisify(execFile);

export const STALLED_THRESHOLD_SEC = 300;
export const DEADLOCK_GRACE_SEC = 60;
export const RAW_TAIL_CHARS = 64 * 1024;

const TOPIC_RE = /^[A-Za-z0-9._-]+$/;
const LOG_RE = /^\d+-[A-Za-z0-9._-]+\.log$/;
const ANSI_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]/g;
const PEER_STATES = new Set(["waiting", "needs_you", "verified", "merged", "closed"]);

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

function assertTopicName(value) {
  if (!validTopicName(value)) {
    throw new PeerStoreError("invalid topic name", 400, "INVALID_TOPIC");
  }
}

function assertRawFileName(value) {
  if (!validRawFileName(value)) {
    throw new PeerStoreError("invalid raw file name", 400, "INVALID_FILE");
  }
}

function integerOrNull(value) {
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) return null;
  const number = Number(text);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function trimOrNull(value) {
  const text = String(value ?? "").trim();
  return text || null;
}

function nonEmptyLines(value) {
  return String(value ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function parseKeyValue(text) {
  const values = {};
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    const index = line.indexOf("=");
    if (index < 0) continue;
    values[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return values;
}

function parseStateJson(text) {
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

function parseBoardEntries(text) {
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

function parseStateUsage(usage) {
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

function aggregateUsage(topics) {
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

function parseBoardTasks(text) {
  const parsed = parseStateJson(text);
  if (!parsed || !Array.isArray(parsed.tasks)) return [];
  return parsed.tasks
    .filter((item) => item && typeof item === "object")
    .map((item) => ({
      id: integerOrNull(item.id) ?? 0,
      parentId: integerOrNull(item.parent_id),
      title: typeof item.title === "string" ? item.title : "",
      body: typeof item.body === "string" ? item.body : "",
      status: trimOrNull(item.status) ?? "open",
      owner: trimOrNull(item.owner),
      result: typeof item.result === "string" ? item.result : "",
      createdAt: trimOrNull(item.created_at),
      updatedAt: trimOrNull(item.updated_at),
    }))
    .filter((item) => item.id > 0);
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

async function readdirOrEmpty(filePath) {
  try {
    return await fs.readdir(filePath, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
    throw error;
  }
}

function isoOrNull(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function parseElapsedSeconds(value) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  let days = 0;
  let clock = text;
  if (text.includes("-")) {
    const [dayPart, rest] = text.split("-", 2);
    days = Number.parseInt(dayPart, 10);
    clock = rest;
    if (!Number.isFinite(days)) return null;
  }
  const parts = clock.split(":").map((part) => Number.parseInt(part, 10));
  if (parts.some((part) => !Number.isFinite(part))) return null;
  if (parts.length === 2) return days * 86400 + parts[0] * 60 + parts[1];
  if (parts.length === 3) {
    return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  return null;
}

function normalizeInspection(result) {
  if (!result) return null;
  if (result === true) {
    return {
      alive: true,
      zombie: false,
      stat: "S",
      command: "peer.sh",
      elapsedSec: null,
    };
  }
  if (result === false) return null;
  if (typeof result !== "object") return null;
  const stat = String(result.stat || result.state || result.status || "").trim();
  const alive = result.alive !== false && stat !== "X";
  if (!alive) return null;
  return {
    pid: integerOrNull(result.pid),
    ppid: integerOrNull(result.ppid),
    pgid: integerOrNull(result.pgid),
    stat,
    zombie: stat.startsWith("Z"),
    etime: result.etime ? String(result.etime) : null,
    elapsedSec:
      Number.isFinite(result.elapsedSec) && result.elapsedSec >= 0
        ? Math.floor(result.elapsedSec)
        : parseElapsedSeconds(result.etime),
    command: String(
      result.command || result.args || result.cmdline || result.cmd || "",
    ).trim(),
  };
}

export function isPeerScriptCommand(command) {
  const tokens = String(command ?? "").trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  const first = tokens[0].replaceAll("\\", "/").split("/").pop();
  if (first === "peer.sh" || first === "peer-bin") return true;
  if (["bash", "sh", "zsh", "dash"].includes(first)) {
    const rest = tokens
      .slice(1)
      .join(" ")
      .replaceAll("\\", "/")
      .replace(/["']/g, "");
    return /(?:^|\s|\/)(?:peer\.sh|peer-bin)(?:\s|$)/.test(rest);
  }
  return false;
}

async function execText(command, args, options = {}) {
  try {
    const { stdout } = await execFileAsync(command, args, {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: options.timeout ?? 5000,
      ...options,
    });
    return stdout;
  } catch (error) {
    if (error.stdout) return String(error.stdout);
    return "";
  }
}

async function listProcessTable() {
  const output = await execText("ps", [
    "-eo",
    "pid=,ppid=,pgid=,stat=,etime=,command=",
  ]);
  const processes = [];
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/,
    );
    if (!match) continue;
    processes.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      stat: match[4],
      etime: match[5],
      command: match[6],
    });
  }
  return processes;
}

export function createProcInspector(options = {}) {
  const lsofPath = options.lsofPath || (existsSync("/usr/sbin/lsof") ? "/usr/sbin/lsof" : "lsof");

  return {
    async inspectProcess(pid) {
      const numeric = integerOrNull(pid);
      if (!numeric) return null;
      const output = await execText("ps", [
        "-o",
        "pid=,ppid=,pgid=,stat=,etime=,command=",
        "-p",
        String(numeric),
      ]);
      const line = output.trim();
      if (!line) return null;
      const match = line.match(
        /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/,
      );
      if (!match) return null;
      return normalizeInspection({
        pid: Number(match[1]),
        ppid: Number(match[2]),
        pgid: Number(match[3]),
        stat: match[4],
        etime: match[5],
        command: match[6],
        alive: true,
      });
    },

    async listChildren({ peerHome, sid, token, lockPid } = {}) {
      const numericSid = integerOrNull(sid);
      const numericLockPid = integerOrNull(lockPid);
      if (!token || !numericSid) return [];
      if (
        !/^[A-Za-z0-9._-]+$/.test(token) ||
        token === "." ||
        token === ".."
      ) {
        return [];
      }

      const processes = await listProcessTable();
      const byPid = new Map(processes.map((process) => [process.pid, process]));
      const markerPids = new Set();

      if (existsSync("/proc/self/environ")) {
        const needle = Buffer.from(`=${token}\0`);
        await Promise.all(
          processes.map(async (process) => {
            try {
              const environ = await fs.readFile(`/proc/${process.pid}/environ`);
              if (environ.includes(needle)) markerPids.add(process.pid);
            } catch {
              // Processes can exit or belong to another user while scanning.
            }
          }),
        );
      }

      const marker = path.join(peerHome, "rounds", token);
      if (existsSync(marker)) {
        const output = await execText(lsofPath, ["-t", "--", marker]);
        for (const value of output.split(/\s+/)) {
          const pid = integerOrNull(value);
          if (pid) markerPids.add(pid);
        }
      }

      if (!markerPids.size) return [];

      const selected = new Set(markerPids);
      for (const process of processes) {
        if (process.pgid === numericSid) selected.add(process.pid);
      }

      let changed = true;
      while (changed) {
        changed = false;
        for (const process of processes) {
          if (selected.has(process.ppid) && !selected.has(process.pid)) {
            selected.add(process.pid);
            changed = true;
          }
        }
      }

      return processes
        .filter((process) => {
          if (!selected.has(process.pid)) return false;
          if (process.pid === numericSid || process.pid === numericLockPid) return false;
          if (process.pid === process.pgid && isPeerScriptCommand(process.command)) return false;
          if (process.stat.startsWith("Z")) return false;
          return true;
        })
        .map((process) => ({
          pid: process.pid,
          stat: process.stat,
          etime: process.etime,
          command: process.command.slice(0, 1000),
        }))
        .sort((a, b) => a.pid - b.pid);
    },
  };
}

export function normalizeProcInspector(inspector) {
  if (!inspector) return createProcInspector();
  if (typeof inspector === "function") {
    return {
      inspectProcess: inspector,
      listChildren: async () => [],
    };
  }
  const inspectProcess =
    inspector.inspectProcess ||
    inspector.inspectPid ||
    inspector.getProcess ||
    inspector.inspect ||
    (() => null);
  return {
    inspectProcess: (pid) => inspectProcess.call(inspector, pid),
    listChildren:
      typeof inspector.listChildren === "function"
        ? (context) => inspector.listChildren.call(inspector, context)
        : async () => [],
  };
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

function sortLogNames(names) {
  return [...names].sort((left, right) => {
    const leftNumber = Number.parseInt(left, 10);
    const rightNumber = Number.parseInt(right, 10);
    if (leftNumber !== rightNumber) return leftNumber - rightNumber;
    return left.localeCompare(right);
  });
}

export class PeerStore {
  constructor(options = {}) {
    this.peerHome = path.resolve(
      options.peerHome ||
        process.env.PEER_HOME ||
        path.join(os.homedir(), ".peer"),
    );
    this.now = options.now || (() => new Date());
    this.procInspector = normalizeProcInspector(options.procInspector);
    this.maxParallel =
      integerOrNull(options.maxParallel ?? process.env.PEER_MAX_PARALLEL) || 10;
  }

  nowMs() {
    const value = typeof this.now === "function" ? this.now() : this.now;
    if (value instanceof Date) return value.getTime();
    if (typeof value === "number") return value;
    const parsed = new Date(value).getTime();
    return Number.isNaN(parsed) ? Date.now() : parsed;
  }

  nowIso() {
    return new Date(this.nowMs()).toISOString();
  }

  topicDir(topic) {
    assertTopicName(topic);
    return path.join(this.peerHome, "topics", topic);
  }

  rawDir(topic) {
    return path.join(this.topicDir(topic), "raw");
  }

  rawFile(topic, file) {
    assertRawFileName(file);
    return path.join(this.rawDir(topic), file);
  }

  async inspectProcess(pid) {
    const numeric = integerOrNull(pid);
    if (!numeric) return null;
    return normalizeInspection(await this.procInspector.inspectProcess(numeric));
  }

  async getConfig() {
    return parseKeyValue(await readText(path.join(this.peerHome, "config")));
  }

  async getScopes() {
    const root = path.join(this.peerHome, "current");
    const entries = await readdirOrEmpty(root);
    const scopes = [];
    for (const entry of entries.filter((item) => item.isDirectory())) {
      const dir = path.join(root, entry.name);
      const files = await readdirOrEmpty(dir);
      const current = {};
      let lastAgent = null;
      for (const file of files.filter((item) => item.isFile())) {
        const value = trimOrNull(await readText(path.join(dir, file.name)));
        if (file.name === ".last") lastAgent = value;
        else if (!file.name.startsWith(".")) current[file.name] = value;
      }
      const sortedCurrent = Object.fromEntries(
        Object.entries(current).sort(([left], [right]) => left.localeCompare(right)),
      );
      scopes.push({
        scope: entry.name,
        lastAgent,
        current: sortedCurrent,
      });
    }
    return scopes.sort((left, right) => left.scope.localeCompare(right.scope));
  }

  async getResourceLocks() {
    const root = path.join(this.peerHome, "res");
    const entries = await readdirOrEmpty(root);
    const locks = [];
    for (const entry of entries.filter((item) => item.isDirectory())) {
      const dir = path.join(root, entry.name);
      const pid = integerOrNull(await readText(path.join(dir, "pid")));
      let process = null;
      if (pid) {
        try {
          process = await this.inspectProcess(pid);
        } catch {
          process = null;
        }
      }
      locks.push({
        resource: entry.name,
        pid,
        alive: Boolean(process && !process.zombie),
        topic: trimOrNull(await readText(path.join(dir, "topic"))),
      });
    }
    return locks.sort((left, right) => left.resource.localeCompare(right.resource));
  }

  async _collectTopic(topic, options = {}) {
    assertTopicName(topic);
    const dir = this.topicDir(topic);
    const dirStat = await statOrNull(dir);
    if (!dirStat || !dirStat.isDirectory()) {
      throw new PeerStoreError(`topic not found: ${topic}`, 404, "TOPIC_NOT_FOUND");
    }

    const rootEntries = await readdirOrEmpty(dir);
    const rawEntries = await readdirOrEmpty(path.join(dir, "raw"));
    const rootNames = new Set(rootEntries.map((entry) => entry.name));
    const rawNames = rawEntries.map((entry) => entry.name);
    const logNames = sortLogNames(
      rawNames.filter((name) => LOG_RE.test(name)),
    );
    const latestLogName = logNames.at(-1) || null;

    const [
      metaText,
      infoText,
      lockPidText,
      roundText,
      parentText,
      branchesText,
      mergedText,
      stateText,
      worktreeText,
      usageText,
    ] = await Promise.all([
      readText(path.join(dir, "meta")),
      readText(path.join(dir, "lock", "info")),
      readText(path.join(dir, "lock", "pid")),
      readText(path.join(dir, "lock", "round")),
      readText(path.join(dir, "parent")),
      readText(path.join(dir, "branches")),
      readText(path.join(dir, "merged")),
      readText(path.join(dir, "state.json")),
      readText(path.join(dir, "worktree")),
      readText(path.join(dir, "usage.jsonl")),
    ]);

    const meta = parseKeyValue(metaText);
    const info = parseKeyValue(infoText);
    const round = parseKeyValue(roundText);
    const topicState = parseStateJson(stateText);
    const worktreeKv = parseKeyValue(worktreeText);
    const worktreeCleaned = Object.hasOwn(worktreeKv, "cleaned");
    const statePeerState = trimOrNull(topicState?.status);
    const peerState = PEER_STATES.has(statePeerState) ? statePeerState : null;
    const project = trimOrNull(topicState?.project);
    const goal = trimOrNull(topicState?.goal);
    const stateSummary = trimOrNull(topicState?.summary);
    const usage =
      parseUsageJsonl(usageText) || parseStateUsage(topicState?.usage);
    const worktreeBranch = worktreeCleaned
      ? null
      : trimOrNull(worktreeKv.branch) || trimOrNull(topicState?.branch);
    const worktreePath = worktreeCleaned
      ? null
      : trimOrNull(worktreeKv.path) || trimOrNull(topicState?.worktree);
    const metaMissing = !rootNames.has("meta");
    const rawAgent = latestLogName ? detectAgent(latestLogName) : null;
    const agent =
      trimOrNull(meta.agent) ||
      trimOrNull(info.agent) ||
      (rawAgent && rawAgent !== "unknown" ? rawAgent : null);
    const cwd = trimOrNull(meta.cwd) || trimOrNull(info.cwd);
    const session = trimOrNull(meta.session);
    const created = trimOrNull(meta.created);
    const repoName = cwd
      ? path.basename(cwd.replace(/[\\/]+$/, "")) || null
      : null;
    const parent = trimOrNull(parentText);
    const merged = trimOrNull(mergedText);
    const branches = nonEmptyLines(branchesText);
    const quotaNames = rawNames.filter((name) => name.endsWith(".quota"));
    const lockDir = path.join(dir, "lock");
    const lockDirStat = (await statOrNull(lockDir)) || null;
    const lockExists = Boolean(lockDirStat?.isDirectory());
    const lockAgeSec = lockDirStat
      ? Math.max(0, Math.floor((this.nowMs() - lockDirStat.mtimeMs) / 1000))
      : 0;
    const lockPid = integerOrNull(lockPidText);
    let process = null;
    if (lockExists && lockPid) {
      try {
        process = await this.inspectProcess(lockPid);
      } catch {
        process = null;
      }
    }
    const processMatches =
      Boolean(process) &&
      !process.zombie &&
      isPeerScriptCommand(process.command);

    let deadlock = null;
    if (lockExists) {
      if (lockPid && !processMatches) {
        deadlock = { pid: lockPid, lockAgeSec };
      } else if (!lockPid && lockAgeSec > DEADLOCK_GRACE_SEC) {
        deadlock = { pid: null, lockAgeSec };
      }
    }

    const latestLogStat = latestLogName
      ? await statOrNull(path.join(dir, "raw", latestLogName))
      : null;
    const latestBase = latestLogName ? path.join(dir, "raw", latestLogName) : null;
    const latestAnswerStat = latestBase
      ? await statOrNull(`${latestBase}.answer`)
      : null;
    const latestErrorStat = latestBase
      ? await statOrNull(`${latestBase}.err`)
      : null;

    let running = null;
    if (lockExists && !deadlock && processMatches) {
      const lastLogAgeSec = Math.max(
        0,
        Math.floor(
          (this.nowMs() -
            (latestLogStat?.mtimeMs ?? lockDirStat?.mtimeMs ?? this.nowMs())) /
            1000,
        ),
      );
      const stalled = lastLogAgeSec >= STALLED_THRESHOLD_SEC;
      const sid = integerOrNull(round.sid);
      const token = trimOrNull(round.token);
      let children = [];
      try {
        children = await this.procInspector.listChildren({
          peerHome: this.peerHome,
          sid,
          token,
          lockPid,
          agent,
        });
      } catch {
        children = [];
      }
      running = {
        pid: lockPid,
        alive: true,
        elapsedSec: process?.elapsedSec ?? lockAgeSec,
        timeoutSec: numberOrNull(info.timeout),
        uses: String(info.uses || "")
          .split(/[,\s]+/)
          .filter(Boolean),
        lastLogAgeSec,
        stalled,
        latestLogFile: latestLogName,
        sid,
        token,
        children: Array.isArray(children) ? children : [],
      };
    }

    const hasAnswer = Boolean(latestAnswerStat?.isFile());
    const hasError = Boolean(latestErrorStat?.isFile() && latestErrorStat.size > 0);
    const failed = Boolean(
      latestLogName &&
        (hasError || !hasAnswer || (latestAnswerStat?.isFile() && latestAnswerStat.size === 0)),
    );

    let status = "idle";
    if (deadlock) status = "deadlock";
    else if (running?.stalled) status = "stalled";
    else if (running) status = "running";
    else if (failed) status = "failed";
    else if (parent && merged) status = "merged";
    else if (parent && !merged) status = "unmerged";

    const timestampCandidates = [
      dirStat.mtimeMs,
      lockDirStat?.mtimeMs,
      latestLogStat?.mtimeMs,
    ];
    for (const name of [
      "meta",
      "parent",
      "branches",
      "merged",
      "task",
      "plan.md",
      "transcript.md",
    ]) {
      if (!rootNames.has(name)) continue;
      const stat = await statOrNull(path.join(dir, name));
      if (stat?.isFile()) timestampCandidates.push(stat.mtimeMs);
    }
    const updatedMs = Math.max(
      ...timestampCandidates.filter((value) => Number.isFinite(value)),
    );

    const summary = {
      name: topic,
      metaMissing,
      agent,
      session,
      cwd,
      repoName,
      created,
      updatedAt: isoOrNull(updatedMs),
      turns: logNames.length,
      parent,
      branches,
      merged,
      hasPlan: rootNames.has("plan.md"),
      quotaFallbackCount: quotaNames.length,
      status,
      deadlock,
      running,
      project,
      worktreeBranch,
      worktreePath,
      peerState,
      goal,
      summary: stateSummary,
      usage,
    };

    const record = {
      summary,
      dir,
      logNames,
      latestLogName,
    };

    if (options.details) {
      record.task = trimOrNull(await readText(path.join(dir, "task")));
      record.plan = parsePlanMarkdown(
        rootNames.has("plan.md")
          ? await readText(path.join(dir, "plan.md"))
          : null,
      );
      record.turns = parseTranscript(
        rootNames.has("transcript.md")
          ? await readText(path.join(dir, "transcript.md"))
          : "",
      );
      record.rounds = [];
      for (const logFile of logNames) {
        const logPath = path.join(dir, "raw", logFile);
        const stat = await statOrNull(logPath);
        if (!stat?.isFile()) continue;
        const errPath = `${logPath}.err`;
        const quotaPath = `${logPath}.quota`;
        const answerPath = `${logPath}.answer`;
        const [errStat, quotaStat, answerStat, errText] = await Promise.all([
          statOrNull(errPath),
          statOrNull(quotaPath),
          statOrNull(answerPath),
          readText(errPath),
        ]);
        record.rounds.push({
          round: Number.parseInt(logFile, 10) || record.rounds.length + 1,
          agent: detectAgent(logFile),
          logFile,
          logBytes: stat.size,
          mtime: isoOrNull(stat.mtimeMs),
          hasAnswer: Boolean(answerStat?.isFile()),
          hasError: Boolean(errStat?.isFile() && errStat.size > 0),
          hasQuotaFallback: Boolean(quotaStat?.isFile()),
          quotaFile: quotaStat?.isFile() ? path.basename(quotaPath) : null,
          errPreview: errText ? errText.slice(0, 500) : "",
        });
      }
    }

    return record;
  }

  async getOverview() {
    const topicsRoot = path.join(this.peerHome, "topics");
    const entries = await readdirOrEmpty(topicsRoot);
    const topicNames = entries
      .filter((entry) => entry.isDirectory() && validTopicName(entry.name))
      .map((entry) => entry.name);
    const records = await Promise.all(
      topicNames.map((name) => this._collectTopic(name)),
    );
    records.sort((left, right) => {
      const byTime =
        new Date(right.summary.updatedAt || 0) - new Date(left.summary.updatedAt || 0);
      return byTime || left.summary.name.localeCompare(right.summary.name);
    });

    const topics = records.map((record) => record.summary);
    const runningCount = topics.filter((topic) =>
      ["running", "stalled"].includes(topic.status),
    ).length;
    const byAgent = {};
    for (const topic of topics) {
      if (!topic.agent) continue;
      byAgent[topic.agent] = (byAgent[topic.agent] || 0) + 1;
    }

    return {
      generatedAt: this.nowIso(),
      peerHome: this.peerHome,
      concurrency: {
        running: runningCount,
        limit: this.maxParallel,
      },
      config: await this.getConfig(),
      stats: {
        totalTopics: topics.length,
        running: topics.filter((topic) => topic.status === "running").length,
        stalled: topics.filter((topic) => topic.status === "stalled").length,
        deadlocks: topics.filter((topic) => topic.status === "deadlock").length,
        unmergedBranches: topics.filter((topic) => topic.parent && !topic.merged)
          .length,
        quotaFallbacks: topics.reduce(
          (sum, topic) => sum + topic.quotaFallbackCount,
          0,
        ),
        byAgent,
        usage: aggregateUsage(topics),
      },
      locks: await this.getResourceLocks(),
      scopes: await this.getScopes(),
      topics,
    };
  }

  async getTopic(topic) {
    const record = await this._collectTopic(topic, { details: true });
    const boardRoot =
      record.summary.parent && validTopicName(record.summary.parent)
        ? record.summary.parent
        : topic;
    const boardEntries = parseBoardEntries(
      await readText(path.join(this.topicDir(boardRoot), "board.jsonl")),
    );
    const boardTasks = parseBoardTasks(
      await readText(path.join(this.topicDir(boardRoot), "tasks.json")),
    );
    return {
      topic: record.summary,
      task: record.task,
      plan: record.plan,
      turns: record.turns,
      rounds: record.rounds,
      boardEntries,
      boardTasks,
    };
  }

  async latestLogFile(topic) {
    const entries = await readdirOrEmpty(this.rawDir(topic));
    return sortLogNames(
      entries
        .filter((entry) => entry.isFile() && LOG_RE.test(entry.name))
        .map((entry) => entry.name),
    ).at(-1);
  }

  async openRawView(topic, file, options = {}) {
    assertTopicName(topic);
    assertRawFileName(file);
    const filePath = this.rawFile(topic, file);
    let stat;
    try {
      stat = await fs.stat(filePath);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") {
        throw new PeerStoreError(`raw file not found: ${file}`, 404, "FILE_NOT_FOUND");
      }
      throw error;
    }
    if (!stat.isFile()) {
      throw new PeerStoreError(`raw file not found: ${file}`, 404, "FILE_NOT_FOUND");
    }

    const buffer = await fs.readFile(filePath);
    const agent = detectAgent(file);
    const parser = new IncrementalLogParser({ agent, file });
    const parsed = parser.push(buffer);
    const mode = options.mode === "raw" ? "raw" : "parsed";
    const limit = Math.max(0, Math.min(5000, Number(options.limit ?? 400) || 0));
    const allEvents = mode === "parsed" ? parsed.events : [];
    const events = limit === 0 ? [] : allEvents.slice(-limit);

    return {
      payload: {
        topic,
        file,
        offset: parsed.nextOffset,
        bytes: stat.size,
        truncated: allEvents.length > events.length,
        events,
        rawTail: buffer.toString("utf8").slice(-RAW_TAIL_CHARS),
      },
      parser,
      buffer,
      readOffset: buffer.length,
      stat,
      path: filePath,
    };
  }

  async getRaw(topic, file, options = {}) {
    const view = await this.openRawView(topic, file, options);
    return view.payload;
  }

  async getRawStat(topic, file) {
    const filePath = this.rawFile(topic, file);
    try {
      return await fs.stat(filePath);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    }
  }

  async readRawRange(topic, file, start, end, maxBytes = 4 * 1024 * 1024) {
    const numericStart = Math.max(0, Number(start) || 0);
    let numericEnd = Number(end);
    if (!Number.isFinite(numericEnd)) numericEnd = numericStart;
    numericEnd = Math.min(numericEnd, numericStart + maxBytes);
    if (numericEnd <= numericStart) return Buffer.alloc(0);

    const filePath = this.rawFile(topic, file);
    const handle = await fs.open(filePath, "r");
    try {
      const length = Math.floor(numericEnd - numericStart);
      const buffer = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const { bytesRead } = await handle.read(
          buffer,
          offset,
          length - offset,
          numericStart + offset,
        );
        if (!bytesRead) break;
        offset += bytesRead;
      }
      return offset === length ? buffer : buffer.subarray(0, offset);
    } finally {
      await handle.close();
    }
  }
}

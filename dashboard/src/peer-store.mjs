import { execFile } from "node:child_process";
import fsSync, { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import {
  isConvergePost,
  parseUsageEntries,
  readBoard,
  readBoardSummaryFast,
} from "./board-reader.mjs";
import {
  IncrementalLogParser,
  detectAgent,
} from "./log-parser.mjs";
import {
  buildSummaryFingerprint,
  extractFallbackSummary,
  readCachedAiSummary,
  readTopicPreviewHead,
} from "./topic-summarizer.mjs";

const execFileAsync = promisify(execFile);

export const DEFAULT_PEER_HOME = path.join(os.homedir(), ".peer");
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
function parseLatestUsageModel(text) {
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

function normalizeSpaces(value) {
  return String(value ?? "").trim().replace(/\s+/g, " ");
}

function normalizeInspection(result) {
  if (!result) return null;
  if (result === true) {
    return {
      alive: true,
      unknown: false,
      zombie: false,
      stat: "S",
      command: "peer.sh",
      lstart: null,
      elapsedSec: null,
    };
  }
  if (result === false) return null;
  if (typeof result !== "object") return null;
  if (result.unknown) {
    return {
      alive: false,
      unknown: true,
      zombie: false,
      stat: "",
      command: "",
      lstart: null,
      elapsedSec: null,
      error: result.error ? String(result.error) : "process inspection unavailable",
    };
  }
  const stat = String(result.stat || result.state || result.status || "").trim();
  const alive = result.alive !== false && stat !== "X";
  if (!alive) return null;
  return {
    pid: integerOrNull(result.pid),
    ppid: integerOrNull(result.ppid),
    pgid: integerOrNull(result.pgid),
    stat,
    unknown: false,
    zombie: stat.startsWith("Z"),
    etime: result.etime ? String(result.etime) : null,
    lstart: result.lstart ? normalizeSpaces(result.lstart) : null,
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
  if (first === "peer.sh" || first === "peer-bin" || first === "peer-shim.sh") return true;
  if (["bash", "sh", "zsh", "dash", "env", "nohup"].includes(first)) {
    const rest = tokens
      .slice(1)
      .join(" ")
      .replaceAll("\\", "/")
      .replace(/["']/g, "");
    return /(?:^|\s|\/)(?:peer\.sh|peer-bin|peer-shim\.sh)(?:\s|$)/.test(rest);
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
  const pidVerifyTtlMs = options.pidVerifyTtlMs ?? 2000;
  const tableTtlMs = options.tableTtlMs ?? 1500;
  const lsofTtlMs = options.lsofTtlMs ?? 5000;

  // Per-PID verified metadata cache: avoids forking `ps -p` 12x/sec during log streaming
  // while still verifying liveness immediately via C-level kill(pid, 0) (~1µs).
  const verifiedPids = new Map();
  let cachedTable = null;
  let cachedTableAtMs = 0;
  let tableInFlight = null;
  const lsofCache = new Map();

  async function getSharedProcessTable() {
    const now = Date.now();
    if (cachedTable && now - cachedTableAtMs < tableTtlMs) {
      return cachedTable;
    }
    if (tableInFlight) return tableInFlight;
    tableInFlight = listProcessTable()
      .then((rows) => {
        cachedTable = rows;
        cachedTableAtMs = Date.now();
        return rows;
      })
      .finally(() => {
        tableInFlight = null;
      });
    return tableInFlight;
  }

  async function getMarkerPidsCached(marker, token) {
    const now = Date.now();
    const hit = lsofCache.get(token);
    if (hit && now - hit.atMs < lsofTtlMs) {
      return hit.pids;
    }
    if (hit?.inFlight) return hit.inFlight;
    const promise = execText(lsofPath, ["-t", "--", marker])
      .then((output) => {
        const pids = [];
        for (const value of output.split(/\s+/)) {
          const pid = integerOrNull(value);
          if (pid) pids.push(pid);
        }
        lsofCache.set(token, { pids, atMs: Date.now(), inFlight: null });
        if (lsofCache.size > 128) {
          const oldest = lsofCache.keys().next().value;
          if (oldest) lsofCache.delete(oldest);
        }
        return pids;
      })
      .catch(() => []);
    lsofCache.set(token, { pids: hit?.pids || [], atMs: hit?.atMs || 0, inFlight: promise });
    return promise;
  }

  return {
    async inspectProcess(pid) {
      const numeric = integerOrNull(pid);
      if (!numeric) return null;

      // Fast C-level existence check (~1µs): avoids forking `ps` on dead PIDs!
      try {
        process.kill(numeric, 0);
      } catch (err) {
        if (err && err.code === "ESRCH") {
          verifiedPids.delete(numeric);
          return null;
        }
        // EPERM means the PID exists under another user; fall through to ps.
      }

      const now = Date.now();
      const cached = verifiedPids.get(numeric);
      if (cached && now - cached.verifiedAtMs < pidVerifyTtlMs) {
        const extraSec = Math.max(0, Math.floor((now - cached.verifiedAtMs) / 1000));
        return {
          ...cached.info,
          elapsedSec:
            cached.info.elapsedSec !== null
              ? cached.info.elapsedSec + extraSec
              : null,
        };
      }

      const psEnv = { ...process.env, LC_ALL: "C", LANG: "C", TZ: "UTC" };
      let stdout = "";
      try {
        const res = await execFileAsync(
          "ps",
          ["-o", "pid=,ppid=,pgid=,stat=,etime=,lstart=,command=", "-p", String(numeric)],
          { encoding: "utf8", env: psEnv, maxBuffer: 4 * 1024 * 1024, timeout: 5000 },
        );
        stdout = res.stdout || "";
      } catch (error) {
        if (error.stdout) {
          stdout = String(error.stdout);
        } else if (error.code === 1 && !error.killed) {
          verifiedPids.delete(numeric);
          return null;
        } else {
          return normalizeInspection({
            unknown: true,
            error: error.message || "ps failed",
          });
        }
      }
      const line = stdout.trim();
      if (!line) {
        verifiedPids.delete(numeric);
        return null;
      }
      let normalized = null;
      const match = line.match(
        /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/,
      );
      if (!match) {
        const plain = (
          await execText(
            "ps",
            ["-o", "pid=,ppid=,pgid=,stat=,etime=,command=", "-p", String(numeric)],
            { env: psEnv },
          )
        ).trim();
        const fallback = plain.match(
          /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/,
        );
        if (!fallback) {
          verifiedPids.delete(numeric);
          return null;
        }
        normalized = normalizeInspection({
          pid: Number(fallback[1]),
          ppid: Number(fallback[2]),
          pgid: Number(fallback[3]),
          stat: fallback[4],
          etime: fallback[5],
          command: fallback[6],
          alive: true,
        });
      } else {
        normalized = normalizeInspection({
          pid: Number(match[1]),
          ppid: Number(match[2]),
          pgid: Number(match[3]),
          stat: match[4],
          etime: match[5],
          lstart: match[6],
          command: match[7],
          alive: true,
        });
      }

      if (normalized && !normalized.unknown && !normalized.zombie) {
        verifiedPids.set(numeric, { info: normalized, verifiedAtMs: Date.now() });
        if (verifiedPids.size > 256) {
          const oldest = verifiedPids.keys().next().value;
          if (oldest !== undefined) verifiedPids.delete(oldest);
        }
      } else {
        verifiedPids.delete(numeric);
      }
      return normalized;
    },

    async listChildren({ peerHome, sid, token, lockPid, fastOnly = false } = {}) {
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

      const processes = await getSharedProcessTable();
      const selected = new Set();

      // Primary fast path (~0.05ms, zero lsof!): every peer round runs in a dedicated
      // POSIX session (`setsid`), so direct/group members share pgid === sid or descend
      // via ppid from sid / lockPid.
      for (const proc of processes) {
        if (
          proc.pid === numericSid ||
          proc.pgid === numericSid ||
          (numericLockPid && proc.pid === numericLockPid)
        ) {
          selected.add(proc.pid);
        }
      }

      // Only pay for kernel FD/environ scans when explicitly inspecting a single topic detail
      // (never on 80ms/1s overview ticks across N active topics!).
      if (!fastOnly) {
        if (existsSync("/proc/self/environ")) {
          const needle = Buffer.from(`=${token}\0`);
          await Promise.all(
            processes.map(async (proc) => {
              try {
                const environ = await fs.readFile(`/proc/${proc.pid}/environ`);
                if (environ.includes(needle)) selected.add(proc.pid);
              } catch {
                // ignore exited/foreign processes
              }
            }),
          );
        } else if (peerHome) {
          const marker = path.join(peerHome, "rounds", token);
          if (existsSync(marker)) {
            const pids = await getMarkerPidsCached(marker, token);
            for (const pid of pids) selected.add(pid);
          }
        }
      }

      if (!selected.size) return [];

      let changed = true;
      while (changed) {
        changed = false;
        for (const proc of processes) {
          if (selected.has(proc.ppid) && !selected.has(proc.pid)) {
            selected.add(proc.pid);
            changed = true;
          }
        }
      }

      return processes
        .filter((proc) => {
          if (!selected.has(proc.pid)) return false;
          if (proc.pid === numericSid || proc.pid === numericLockPid) return false;
          if (proc.pid === proc.pgid && isPeerScriptCommand(proc.command)) return false;
          if (proc.stat.startsWith("Z")) return false;
          return true;
        })
        .map((proc) => ({
          pid: proc.pid,
          stat: proc.stat,
          etime: proc.etime,
          command: proc.command.slice(0, 1000),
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

const ORCH_MAX_DEPTH = 8;
const ARTIFACT_RE = /^(?:discuss|spawn)-[A-Za-z0-9._-]+\.md$/;
const TASK_DONE_STATUSES = new Set(["done", "proved"]);
const BRANCH_DONE_PEER_STATES = new Set(["merged", "closed", "verified", "done"]);
const STAGE_LABELS = {
  dispatch: "调度分发",
  execute: "并行执行",
  board: "黑板协作",
  converge: "收敛收口",
};

// Go writes timestamps as "2006-01-02 15:04:05 MST" (CST on this host); V8's
// Date.parse reads bare "CST" as US Central (-06:00), so normalize explicitly.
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

function compactPreview(text, limit = 120) {
  const oneLine = String(text ?? "").replace(/\s+/g, " ").trim();
  if (oneLine.length <= limit) return oneLine;
  return `${oneLine.slice(0, Math.max(1, limit - 1))}…`;
}

function orchestrationLabel(name, rootTopic) {
  if (name === rootTopic) return name;
  const prefix = `${rootTopic}.`;
  return name.startsWith(prefix) && name.length > prefix.length
    ? name.slice(prefix.length)
    : name;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle];
  return Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

// Max distinct topics active at the same instant; intervals of the same topic
// are unioned so an active span plus a fallback span never inflates the count.
function computePeakConcurrency(spans) {
  const events = [];
  for (const span of spans) {
    if (!Number.isFinite(span.startMs) || !Number.isFinite(span.endMs)) continue;
    const start = Math.min(span.startMs, span.endMs);
    const end = Math.max(span.startMs, span.endMs);
    events.push({ timeMs: start, topic: span.topic, delta: 1 });
    events.push({ timeMs: end, topic: span.topic, delta: -1 });
  }
  events.sort((left, right) => left.timeMs - right.timeMs || left.delta - right.delta);
  const activeByTopic = new Map();
  let activeTopics = 0;
  let peak = 0;
  for (const event of events) {
    const count = activeByTopic.get(event.topic) || 0;
    const next = count + event.delta;
    if (next <= 0) {
      if (count > 0) activeTopics -= 1;
      activeByTopic.delete(event.topic);
    } else {
      if (count === 0) activeTopics += 1;
      activeByTopic.set(event.topic, next);
    }
    if (activeTopics > peak) peak = activeTopics;
  }
  return peak;
}

async function collectArtifacts(dir) {
  const entries = await readdirOrEmpty(dir);
  const names = entries
    .filter((entry) => entry.isFile() && ARTIFACT_RE.test(entry.name))
    .map((entry) => entry.name);
  const artifacts = await Promise.all(
    names.map(async (name) => {
      const stat = await statOrNull(path.join(dir, name));
      if (!stat?.isFile()) return null;
      return { name, bytes: stat.size, mtime: isoOrNull(stat.mtimeMs) };
    }),
  );
  return artifacts
    .filter(Boolean)
    .sort((left, right) => {
      const byTime = new Date(right.mtime || 0) - new Date(left.mtime || 0);
      return byTime || left.name.localeCompare(right.name);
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
    this.reconcileIntervalMs =
      integerOrNull(options.reconcileIntervalMs) || 15_000;

    // Event-driven incremental index & zero-copy snapshot cache
    this._watching = false;
    this._watchers = [];
    this._changeListeners = new Set();
    this._notifyTimer = null;
    this._topicSummaries = new Map();
    this._activeTopics = new Set();
    this._dirtyTopics = new Set();
    this._topicsDirDirty = true;
    this._metaDirty = true;
    this._cachedConfig = null;
    this._cachedScopes = null;
    this._cachedLocks = null;
    this._lastContentBody = null;
    this._lastMetaJson = null;
    this._lastConfigJson = null;
    this._lastLocksJson = null;
    this._lastScopesJson = null;
    this._prevConfigRef = undefined;
    this._prevLocksRef = undefined;
    this._prevScopesRef = undefined;
    this._topicJsonByName = new Map();
    this._prevTopicObjByName = new Map();
    this._patchHistory = [];
    this._latestEventCache = new Map();
    this._diskIndexLoaded = false;
    this._diskIndexEntries = null;
    this._diskIndexSummariesDirMtimeMs = 0;
    this._diskIndexSaveTimer = null;
    this._overviewSnapshot = null;
    this._overviewInFlight = null;
    this._lastReconcileMs = 0;
    this._lastActiveRefreshMs = 0;
    this._revision = 0;
    this._orchCache = new Map();
    if (options.watch) {
      this.startWatch();
    }
  }

  onChange(listener) {
    if (typeof listener !== "function") return () => {};
    this._changeListeners.add(listener);
    return () => {
      this._changeListeners.delete(listener);
    };
  }

  _scheduleNotify() {
    if (this._changeListeners.size === 0 || this._notifyTimer) return;
    this._notifyTimer = setTimeout(() => {
      this._notifyTimer = null;
      for (const listener of [...this._changeListeners]) {
        try {
          listener();
        } catch {
          // ignore listener errors
        }
      }
    }, 80);
    this._notifyTimer.unref?.();
  }

  invalidate(topic = null) {
    if (topic && validTopicName(topic)) {
      this._dirtyTopics.add(topic);
    } else {
      this._topicsDirDirty = true;
      this._metaDirty = true;
    }
    this._orchCache.clear();
    this._scheduleNotify();
  }

  startWatch() {
    if (this._watching) return true;
    this._watching = true;
    this._topicsDirDirty = true;
    this._metaDirty = true;

    const handleEvent = (eventType, filename) => {
      const rel = String(filename || "").replace(/\\/g, "/");
      if (!rel) {
        this._topicsDirDirty = true;
        this._metaDirty = true;
        this._orchCache.clear();
        this._scheduleNotify();
        return;
      }
      if (rel.startsWith("cache/overview-index")) {
        return;
      }
      if (rel.startsWith("cache/summaries/")) {
        const base = path.basename(rel);
        const topic = base.endsWith(".json") ? base.slice(0, -5) : "";
        if (topic && validTopicName(topic)) {
          this._dirtyTopics.add(topic);
          this._scheduleNotify();
          return;
        }
      }
      if (rel === "topics" || rel.startsWith("topics/")) {
        const rest = rel.slice("topics/".length);
        const firstSep = rest.indexOf("/");
        const topic = firstSep >= 0 ? rest.slice(0, firstSep) : rest;
        if (topic && validTopicName(topic)) {
          this._dirtyTopics.add(topic);
          for (const [key, cached] of this._orchCache.entries()) {
            if (key === topic || cached.memberNames.includes(topic)) {
              this._orchCache.delete(key);
            }
          }
          if (firstSep < 0 || eventType === "rename") {
            this._topicsDirDirty = true;
          }
        } else {
          this._topicsDirDirty = true;
        }
      } else {
        this._metaDirty = true;
      }
      this._scheduleNotify();
    };

    try {
      if (existsSync(this.peerHome)) {
        const watcher = fsSync.watch(
          this.peerHome,
          { recursive: true, persistent: false },
          handleEvent,
        );
        watcher.on("error", () => {
          this._topicsDirDirty = true;
          this._metaDirty = true;
        });
        this._watchers.push(watcher);
      }
    } catch {
      try {
        const topicsRoot = path.join(this.peerHome, "topics");
        if (existsSync(topicsRoot)) {
          const watcher = fsSync.watch(
            topicsRoot,
            { persistent: false },
            (eventType, filename) =>
              handleEvent(eventType, filename ? `topics/${filename}` : "topics"),
          );
          watcher.on("error", () => {
            this._topicsDirDirty = true;
          });
          this._watchers.push(watcher);
        }
      } catch {
        // Ignore watch setup failure; periodic reconcile handles updates
      }
    }
    return true;
  }

  close() {
    this._watching = false;
    if (this._notifyTimer) {
      clearTimeout(this._notifyTimer);
      this._notifyTimer = null;
    }
    if (this._diskIndexSaveTimer) {
      clearTimeout(this._diskIndexSaveTimer);
      this._diskIndexSaveTimer = null;
    }
    for (const watcher of this._watchers) {
      try {
        watcher.close();
      } catch {
        // ignore close error
      }
    }
    this._watchers = [];
    this._changeListeners.clear();
    this._orchCache.clear();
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
      let topics = [];
      for (const file of files.filter((item) => item.isFile())) {
        if (file.name === ".topics") {
          topics = nonEmptyLines(await readText(path.join(dir, file.name)));
          continue;
        }
        const value = trimOrNull(await readText(path.join(dir, file.name)));
        if (file.name === ".last") lastAgent = value;
        else if (!file.name.startsWith(".")) current[file.name] = value;
      }
      const sortedCurrent = Object.fromEntries(
        Object.entries(current).sort(([left], [right]) => left.localeCompare(right)),
      );
      const scopeEntry = {
        scope: entry.name,
        lastAgent,
        current: sortedCurrent,
      };
      if (topics.length > 0) scopeEntry.topics = topics;
      scopes.push(scopeEntry);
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

    const hasRoot = (name) => rootNames.has(name);
    const [
      metaText,
      infoText,
      lockPidText,
      ownerText,
      phaseText,
      roundText,
      parentText,
      branchesText,
      mergedText,
      closedText,
      stateText,
      worktreeText,
      usageText,
    ] = await Promise.all([
      hasRoot("meta") ? readText(path.join(dir, "meta")) : "",
      hasRoot("lock") ? readText(path.join(dir, "lock", "info")) : "",
      hasRoot("lock") ? readText(path.join(dir, "lock", "pid")) : "",
      hasRoot("lock") ? readText(path.join(dir, "lock", "owner")) : "",
      hasRoot("lock") ? readText(path.join(dir, "lock", "phase")) : "",
      hasRoot("lock") ? readText(path.join(dir, "lock", "round")) : "",
      hasRoot("parent") ? readText(path.join(dir, "parent")) : "",
      hasRoot("branches") ? readText(path.join(dir, "branches")) : "",
      hasRoot("merged") ? readText(path.join(dir, "merged")) : "",
      hasRoot("closed") ? readText(path.join(dir, "closed")) : "",
      hasRoot("state.json") ? readText(path.join(dir, "state.json")) : "",
      hasRoot("worktree") ? readText(path.join(dir, "worktree")) : "",
      hasRoot("usage.jsonl") ? readText(path.join(dir, "usage.jsonl")) : "",
    ]);

    const meta = parseKeyValue(metaText);
    const info = parseKeyValue(infoText);
    const owner = parseKeyValue(ownerText);
    const phaseKv = parseKeyValue(phaseText);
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
    const topicModel = parseLatestUsageModel(usageText);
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
    const mergedAt = merged || trimOrNull(topicState?.merged_at);
    const closedAt = trimOrNull(closedText) || trimOrNull(topicState?.closed_at);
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
      } catch (error) {
        process = normalizeInspection({
          unknown: true,
          error: error?.message || "inspect error",
        });
      }
    }
    const processUnknown = Boolean(process?.unknown);
    const expectedStart = normalizeSpaces(owner.start);
    const ownerMismatch = Boolean(
      process &&
        !processUnknown &&
        expectedStart &&
        process.lstart &&
        expectedStart !== normalizeSpaces(process.lstart),
    );
    const processMatches =
      Boolean(process) &&
      !processUnknown &&
      !process.zombie &&
      !ownerMismatch &&
      isPeerScriptCommand(process.command);

    let deadlock = null;
    if (lockExists && !processUnknown) {
      if (lockPid && !processMatches) {
        deadlock = {
          pid: lockPid,
          lockAgeSec,
          reason: ownerMismatch ? "pid-reused" : "owner-dead",
        };
      } else if (!lockPid && lockAgeSec > DEADLOCK_GRACE_SEC) {
        deadlock = {
          pid: null,
          lockAgeSec,
          reason: "no-owner-timeout",
        };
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
    const latestQuotaStat = latestBase
      ? await statOrNull(`${latestBase}.quota`)
      : null;

    let running = null;
    if (lockExists && !deadlock && (processMatches || processUnknown)) {
      const phase = trimOrNull(phaseKv.phase);
      const outputMode =
        trimOrNull(info.output_mode) ||
        (agent === "qoder" ? "buffered" : "stream");
      const phaseRawFile =
        phaseKv.raw_file && LOG_RE.test(phaseKv.raw_file)
          ? phaseKv.raw_file
          : null;
      const currentRoundLogStat = phaseRawFile
        ? await statOrNull(path.join(dir, "raw", phaseRawFile))
        : latestLogStat;
      const phaseUpdatedSec = integerOrNull(phaseKv.updated);
      const phaseUpdatedMs = phaseUpdatedSec ? phaseUpdatedSec * 1000 : null;
      const anchorMs = phaseRawFile
        ? (currentRoundLogStat?.mtimeMs ??
            phaseUpdatedMs ??
            lockDirStat?.mtimeMs ??
            this.nowMs())
        : phase === "queue_resources" || phase === "starting"
          ? (phaseUpdatedMs ?? lockDirStat?.mtimeMs ?? this.nowMs())
          : (latestLogStat?.mtimeMs ?? lockDirStat?.mtimeMs ?? this.nowMs());
      const lastLogAgeSec = Math.max(
        0,
        Math.floor((this.nowMs() - anchorMs) / 1000),
      );
      const suppressStalled =
        processUnknown ||
        phase === "queue_resources" ||
        phase === "starting" ||
        phase === "finalizing" ||
        outputMode === "buffered";
      const stalled = !suppressStalled && lastLogAgeSec >= STALLED_THRESHOLD_SEC;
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
          fastOnly: !options.details,
        });
      } catch {
        children = [];
      }
      const phaseElapsedSec =
        phaseUpdatedMs !== null
          ? Math.max(0, Math.floor((this.nowMs() - phaseUpdatedMs) / 1000))
          : null;
      running = {
        pid: lockPid,
        alive: !processUnknown,
        elapsedSec:
          phaseElapsedSec !== null &&
          (process?.elapsedSec == null || phaseElapsedSec <= process.elapsedSec + 2)
            ? phaseElapsedSec
            : (process?.elapsedSec ?? lockAgeSec),
        timeoutSec: numberOrNull(info.timeout),
        uses: String(info.uses || "")
          .split(/[,\s]+/)
          .filter(Boolean),
        phase,
        outputMode,
        inspectWarning: processUnknown ? (process?.error || "ps unavailable") : null,
        lastLogAgeSec,
        stalled,
        latestLogFile: phaseRawFile || latestLogName,
        sid,
        token,
        children: Array.isArray(children) ? children : [],
      };
    }

    const stateLastRc =
      topicState && typeof topicState.last_rc === "number" && Number.isInteger(topicState.last_rc)
        ? topicState.last_rc
        : null;
    const hasNonEmptyAnswer = Boolean(
      latestAnswerStat?.isFile() && latestAnswerStat.size > 0,
    );
    const hasError = Boolean(latestErrorStat?.isFile() && latestErrorStat.size > 0);
    const isResolvedMerged = Boolean(
      (parent && mergedAt) || statePeerState === "merged",
    );
    const isResolvedClosed = Boolean(closedAt || statePeerState === "closed");
    // Re-check real completion state:
    // 1. Merged / closed topics are resolved and must not stay red as historical failures.
    // 2. A round with state.last_rc === 0 and a non-empty .answer succeeded even if stderr had warnings.
    const rawFailed = Boolean(
      !isResolvedMerged &&
        !isResolvedClosed &&
        latestLogName &&
        !(stateLastRc === 0 && hasNonEmptyAnswer) &&
        (hasError ||
          !hasNonEmptyAnswer ||
          (stateLastRc !== null && stateLastRc !== 0)),
    );

    let failureReason = null;
    if (rawFailed && !deadlock && !running) {
      let latestErrHead = "";
      if (hasError && latestBase) {
        latestErrHead = (await readText(`${latestBase}.err`)).slice(0, 512);
      }
      const diagText = `${latestErrHead}\n${stateSummary || ""}`;
      if (stateLastRc === 4 || latestQuotaStat?.isFile()) {
        failureReason = "quota";
      } else if (
        stateLastRc === 5 ||
        /退出码\s*(?:124|142)|timed?\s*out|超时中断/i.test(diagText)
      ) {
        failureReason = "timeout";
      } else if (
        stateLastRc === 143 ||
        statePeerState === "interrupted" ||
        (!hasError &&
          !hasNonEmptyAnswer &&
          (stateLastRc === null || stateLastRc === 0))
      ) {
        failureReason = "interrupted";
      } else {
        failureReason = "error";
      }
    }

    const hasPendingWorktree = Boolean(worktreePath || worktreeBranch);
    let status = "idle";
    if (deadlock) status = "deadlock";
    else if (running?.stalled) status = "stalled";
    else if (running) status = "running";
    else if (isResolvedMerged) status = "merged";
    else if (isResolvedClosed) status = "idle";
    else if (rawFailed) status = "failed";
    else if (parent && !closedAt && hasPendingWorktree) status = "unmerged";

    const timestampCandidates = [
      dirStat.mtimeMs,
      lockDirStat?.mtimeMs,
      latestLogStat?.mtimeMs,
    ];
    const touchedNames = [
      "meta",
      "parent",
      "branches",
      "merged",
      "closed",
      "task",
      "plan.md",
      "transcript.md",
      "state.json",
      "usage.jsonl",
      "board.jsonl",
      "tasks.json",
    ].filter((name) => rootNames.has(name));
    const touchedStats = await Promise.all(
      touchedNames.map((name) => statOrNull(path.join(dir, name))),
    );
    const statByName = new Map();
    for (let i = 0; i < touchedNames.length; i += 1) {
      const stat = touchedStats[i];
      if (stat?.isFile()) {
        timestampCandidates.push(stat.mtimeMs);
        statByName.set(touchedNames[i], stat.mtimeMs);
      }
    }
    const updatedMs = Math.max(
      ...timestampCandidates.filter((value) => Number.isFinite(value)),
    );

    const summaryFingerprint = buildSummaryFingerprint({
      turns: logNames.length,
      branchCount: branches.length,
      latestLogMtimeMs: latestLogStat?.mtimeMs || 0,
      transcriptMtimeMs: statByName.get("transcript.md") || 0,
      stateMtimeMs: statByName.get("state.json") || 0,
      taskMtimeMs: statByName.get("task") || 0,
    });
    const cachedAi = await readCachedAiSummary(this.peerHome, topic);
    const aiFresh = Boolean(
      cachedAi && cachedAi.fingerprint === summaryFingerprint,
    );
    let displayTitle = cachedAi?.title || null;
    let displaySummary = cachedAi?.digest || null;
    let summarySource = cachedAi ? "ai" : null;
    if (!displayTitle) {
      let previewHead = { taskText: "", transcriptHead: "" };
      if (!goal && (rootNames.has("task") || rootNames.has("transcript.md"))) {
        previewHead = await readTopicPreviewHead(dir);
      }
      const fallback = extractFallbackSummary({
        name: topic,
        repoName,
        goal,
        stateSummary,
        taskText: previewHead.taskText,
        transcriptHead: previewHead.transcriptHead,
        branches,
      });
      displayTitle = fallback.title;
      displaySummary = fallback.digest;
      summarySource = fallback.source;
    }

    const overviewGoal =
      !options.details && goal && goal.length > 240
        ? compactPreview(goal, 240)
        : goal;
    const overviewSummary =
      !options.details && stateSummary && stateSummary.length > 240
        ? compactPreview(stateSummary, 240)
        : stateSummary;

    let latestEvent = null;
    if (running?.latestLogFile) {
      const logStatForEvent =
        running.latestLogFile === latestLogName
          ? latestLogStat
          : await statOrNull(path.join(dir, "raw", running.latestLogFile));
      if (logStatForEvent?.isFile()) {
        latestEvent = await this._readLatestEventFast(
          topic,
          running.latestLogFile,
          logStatForEvent,
        );
      }
    }

    const summary = {
      name: topic,
      metaMissing,
      agent,
      model: topicModel,
      session,
      cwd,
      repoName,
      created,
      updatedAt: isoOrNull(updatedMs),
      turns: logNames.length,
      parent,
      branches,
      merged,
      mergedAt,
      closedAt,
      hasPlan: rootNames.has("plan.md"),
      hasBoard: hasRoot("board.db") || hasRoot("board.jsonl"),
      boardSummary: await readBoardSummaryFast(dir, rootNames),
      quotaFallbackCount: quotaNames.length,
      status,
      failureReason: status === "failed" ? failureReason : null,
      lastRc: stateLastRc,
      deadlock,
      running,
      latestEvent,
      project,
      worktreeBranch,
      worktreePath,
      peerState,
      goal: overviewGoal,
      summary: overviewSummary,
      displayTitle,
      displaySummary,
      summarySource,
      summaryStale: !aiFresh,
      summaryModel: cachedAi?.model || null,
      summaryFingerprint,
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

  async _readLatestEventFast(topic, file, logStat) {
    if (!logStat || logStat.size <= 0) return null;
    const cacheKey = `${topic}/${file}`;
    const cached = this._latestEventCache.get(cacheKey);
    const ino = logStat.ino || 0;

    if (cached && cached.ino === ino && cached.size === logStat.size) {
      return cached.event;
    }

    // Fast incremental append path: only read & parse newly appended bytes!
    if (
      cached &&
      cached.ino === ino &&
      logStat.size > cached.size &&
      logStat.size - cached.size <= 256 * 1024
    ) {
      try {
        const chunk = await this.readRawRange(
          topic,
          file,
          cached.size,
          logStat.size,
        );
        if (chunk.length > 0) {
          const parsed = cached.parser.push(chunk);
          let lastEv = parsed.events.at(-1) || null;
          if (!lastEv && cached.parser.remainder.length > 0) {
            const flush = new IncrementalLogParser({
              agent: cached.agent,
              file,
              offset: parsed.nextOffset,
              seqStart: cached.parser.nextSeq,
            }).push(Buffer.concat([cached.parser.remainder, Buffer.from("\n")]));
            lastEv = flush.events.at(-1) || null;
          }
          if (lastEv) cached.event = lastEv;
          cached.size = cached.size + chunk.length;
        }
        return cached.event;
      } catch {
        // Fall through to fresh tail parse
      }
    }

    // Cold tail scan: read last 32KB (expanding to 256KB once only if a giant line yielded 0 events)
    const filePath = this.rawFile(topic, file);
    const agent = detectAgent(file);
    for (const windowBytes of [32 * 1024, 256 * 1024]) {
      try {
        let buffer;
        let startOffset = 0;
        if (logStat.size > windowBytes) {
          const fh = await fs.open(filePath, "r");
          try {
            const tmp = Buffer.allocUnsafe(windowBytes);
            const { bytesRead } = await fh.read(
              tmp,
              0,
              windowBytes,
              logStat.size - windowBytes,
            );
            const slice = tmp.subarray(0, bytesRead);
            const firstNl = slice.indexOf(0x0a);
            buffer = firstNl >= 0 ? slice.subarray(firstNl + 1) : slice;
            startOffset = logStat.size - buffer.length;
          } finally {
            await fh.close();
          }
        } else {
          buffer = await fs.readFile(filePath);
        }
        const parser = new IncrementalLogParser({
          agent,
          file,
          offset: startOffset,
        });
        const parsed = parser.push(buffer);
        let events = parsed.events;
        if (parser.remainder.length > 0) {
          const flush = new IncrementalLogParser({
            agent,
            file,
            offset: parsed.nextOffset,
            seqStart: parser.nextSeq,
          }).push(Buffer.concat([parser.remainder, Buffer.from("\n")]));
          if (flush.events.length > 0) {
            events = [...events, ...flush.events];
          }
        }
        if (events.length === 0 && logStat.size > windowBytes && windowBytes < 256 * 1024) {
          continue;
        }
        const event = events.at(-1) || null;
        this._latestEventCache.set(cacheKey, {
          ino,
          size: logStat.size,
          agent,
          parser,
          event,
        });
        if (this._latestEventCache.size > 128) {
          const oldest = this._latestEventCache.keys().next().value;
          if (oldest) this._latestEventCache.delete(oldest);
        }
        return event;
      } catch {
        return null;
      }
    }
    return null;
  }

  _diskIndexPath() {
    return path.join(this.peerHome, "cache", "overview-index-v2.json");
  }

  async _loadDiskIndexOnce() {
    if (this._diskIndexLoaded || !this._watching) return;
    this._diskIndexLoaded = true;
    try {
      const raw = await fs.readFile(this._diskIndexPath(), "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && parsed.version === 2 && parsed.entries && typeof parsed.entries === "object") {
        this._diskIndexEntries = parsed.entries;
        this._diskIndexSummariesDirMtimeMs = Number(parsed.summariesDirMtimeMs) || 0;
      }
    } catch {
      this._diskIndexEntries = null;
    }
  }

  _scheduleSaveDiskIndex(entriesObj, summariesDirMtimeMs) {
    if (!this._watching) return;
    if (this._diskIndexSaveTimer) clearTimeout(this._diskIndexSaveTimer);
    this._diskIndexSaveTimer = setTimeout(async () => {
      this._diskIndexSaveTimer = null;
      if (!this._watching) return;
      try {
        const target = this._diskIndexPath();
        await fs.mkdir(path.dirname(target), { recursive: true });
        const tmp = `${target}.tmp.${process.pid}`;
        await fs.writeFile(
          tmp,
          JSON.stringify({
            version: 2,
            summariesDirMtimeMs,
            entries: entriesObj,
          }),
        );
        await fs.rename(tmp, target);
      } catch {
        // Best-effort cache write; never fail live operations
      }
    }, 1500);
    this._diskIndexSaveTimer.unref?.();
  }

  async _collectTopicWithDiskCache(topic, summariesSame) {
    const cached = this._diskIndexEntries?.[topic];
    if (cached && cached.summary) {
      const s = cached.summary.status;
      if (s !== "running" && s !== "stalled" && s !== "deadlock") {
        const dir = this.topicDir(topic);
        const [dirStat, rawStat, aiStat] = await Promise.all([
          statOrNull(dir),
          statOrNull(path.join(dir, "raw")),
          summariesSame
            ? Promise.resolve(null)
            : statOrNull(path.join(this.peerHome, "cache", "summaries", `${topic}.json`)),
        ]);
        if (!dirStat?.isDirectory()) {
          throw new PeerStoreError(`topic not found: ${topic}`, 404, "TOPIC_NOT_FOUND");
        }
        const rawMtimeMs = rawStat?.mtimeMs || 0;
        const aiMtimeMs = summariesSame
          ? cached.aiMtimeMs || 0
          : (aiStat?.mtimeMs || 0);
        if (
          Math.abs(dirStat.mtimeMs - cached.dirMtimeMs) < 1 &&
          Math.abs(rawMtimeMs - (cached.rawMtimeMs || 0)) < 1 &&
          Math.abs(aiMtimeMs - (cached.aiMtimeMs || 0)) < 1
        ) {
          return {
            summary: cached.summary,
            dirMtimeMs: dirStat.mtimeMs,
            rawMtimeMs,
            aiMtimeMs,
            fromCache: true,
          };
        }
      }
    }
    const record = await this._collectTopic(topic);
    const dir = record.dir;
    const [dirStat, rawStat, aiStat] = await Promise.all([
      statOrNull(dir),
      statOrNull(path.join(dir, "raw")),
      statOrNull(path.join(this.peerHome, "cache", "summaries", `${topic}.json`)),
    ]);
    return {
      summary: record.summary,
      dirMtimeMs: dirStat?.mtimeMs || 0,
      rawMtimeMs: rawStat?.mtimeMs || 0,
      aiMtimeMs: aiStat?.mtimeMs || 0,
      fromCache: false,
    };
  }

  getPatchFramesSince(fromRevision, toRevision) {
    if (
      !Number.isInteger(fromRevision) ||
      fromRevision <= 0 ||
      fromRevision >= toRevision
    ) {
      return null;
    }
    const frames = [];
    let cursor = fromRevision;
    let totalBytes = 0;
    for (const item of this._patchHistory) {
      if (item.baseRevision === cursor) {
        frames.push(item.ssePatchFrame);
        totalBytes += item.ssePatchFrame.length;
        cursor = item.revision;
        if (cursor === toRevision) break;
      }
    }
    if (cursor !== toRevision || totalBytes > 128 * 1024) {
      return null;
    }
    return frames;
  }

  _buildOverviewSnapshot(topics, config, locks, scopes) {
    topics.sort((left, right) => {
      const lu = left.updatedAt || "";
      const ru = right.updatedAt || "";
      if (ru !== lu) return ru > lu ? 1 : -1;
      return left.name.localeCompare(right.name);
    });

    let runningAndStalled = 0;
    let runningCount = 0;
    let stalledCount = 0;
    let deadlocksCount = 0;
    let unmergedCount = 0;
    let quotaFallbacks = 0;
    const byAgent = {};
    this._activeTopics.clear();

    const currentNames = new Set();
    const upserts = [];
    const removed = [];

    for (const topic of topics) {
      currentNames.add(topic.name);
      if (topic.status === "running") {
        runningCount += 1;
        runningAndStalled += 1;
        this._activeTopics.add(topic.name);
      } else if (topic.status === "stalled") {
        stalledCount += 1;
        runningAndStalled += 1;
        this._activeTopics.add(topic.name);
      } else if (topic.status === "deadlock") {
        deadlocksCount += 1;
        this._activeTopics.add(topic.name);
      } else if (topic.status === "unmerged") {
        unmergedCount += 1;
      }
      quotaFallbacks += topic.quotaFallbackCount || 0;
      if (topic.agent) {
        byAgent[topic.agent] = (byAgent[topic.agent] || 0) + 1;
      }

      // Per-topic memoized JSON: only stringify topics whose object reference actually changed!
      const prevObj = this._prevTopicObjByName.get(topic.name);
      if (prevObj !== topic) {
        const nextJson = JSON.stringify(topic);
        const prevJson = this._topicJsonByName.get(topic.name);
        this._prevTopicObjByName.set(topic.name, topic);
        if (nextJson !== prevJson) {
          this._topicJsonByName.set(topic.name, nextJson);
          upserts.push(topic);
        }
      }
    }

    for (const oldName of [...this._topicJsonByName.keys()]) {
      if (!currentNames.has(oldName)) {
        this._topicJsonByName.delete(oldName);
        this._prevTopicObjByName.delete(oldName);
        removed.push(oldName);
      }
    }

    const concurrency = {
      running: runningAndStalled,
      limit: this.maxParallel,
    };
    const stats = {
      totalTopics: topics.length,
      running: runningCount,
      stalled: stalledCount,
      deadlocks: deadlocksCount,
      unmergedBranches: unmergedCount,
      quotaFallbacks,
      byAgent,
      usage: aggregateUsage(topics),
    };
    const configJson =
      config === this._prevConfigRef && this._lastConfigJson !== null
        ? this._lastConfigJson
        : JSON.stringify(config);
    const locksJson =
      locks === this._prevLocksRef && this._lastLocksJson !== null
        ? this._lastLocksJson
        : JSON.stringify(locks);
    const scopesJson =
      scopes === this._prevScopesRef && this._lastScopesJson !== null
        ? this._lastScopesJson
        : JSON.stringify(scopes);
    const configChanged = configJson !== this._lastConfigJson;
    const locksChanged = locksJson !== this._lastLocksJson;
    const scopesChanged = scopesJson !== this._lastScopesJson;
    this._prevConfigRef = config;
    this._prevLocksRef = locks;
    this._prevScopesRef = scopes;

    const headMetaJson = JSON.stringify({
      peerHome: this.peerHome,
      concurrency,
      stats,
    });

    if (
      this._overviewSnapshot &&
      upserts.length === 0 &&
      removed.length === 0 &&
      !configChanged &&
      !locksChanged &&
      !scopesChanged &&
      this._lastMetaJson === headMetaJson
    ) {
      return this._overviewSnapshot;
    }

    const baseRevision = this._revision;
    this._revision += 1;
    const revision = this._revision;
    this._lastMetaJson = headMetaJson;
    this._lastConfigJson = configJson;
    this._lastLocksJson = locksJson;
    this._lastScopesJson = scopesJson;
    const generatedAt = this.nowIso();

    const payload = {
      generatedAt,
      revision,
      peerHome: this.peerHome,
      concurrency,
      config,
      stats,
      locks,
      scopes,
      topics,
    };

    if (baseRevision > 0) {
      const patchPayload = {
        generatedAt,
        revision,
        baseRevision,
        concurrency,
        stats,
        upserts,
        removed,
      };
      if (configChanged) patchPayload.config = config;
      if (locksChanged) patchPayload.locks = locks;
      if (scopesChanged) patchPayload.scopes = scopes;
      const ssePatchFrame = Buffer.from(
        `id: ${revision}\nevent: patch\ndata: ${JSON.stringify(patchPayload)}\n\n`,
      );
      this._patchHistory.push({
        baseRevision,
        revision,
        ssePatchFrame,
      });
      if (this._patchHistory.length > 32) {
        this._patchHistory.shift();
      }
    }

    // Lazily materialize the full 600KB+ jsonBuffer / sseFrame ONLY when requested
    // by a full-snapshot consumer (GET /api/overview, first SSE frame, or legacy stream).
    // Live `?mode=patch` ticks pay 0 bytes of full-array JSON serialization!
    let cachedJsonBuffer = null;
    let cachedSseFrame = null;
    let topicJsonSnapshot = null;
    const captureTopicJsons = () => {
      if (!topicJsonSnapshot) {
        topicJsonSnapshot = topics.map((topic) => JSON.stringify(topic));
      }
      return topicJsonSnapshot;
    };
    const buildFullJsonBuffer = () => {
      if (!cachedJsonBuffer) {
        const headerObj = {
          generatedAt,
          revision,
          peerHome: this.peerHome,
          concurrency,
          config,
          stats,
          locks,
          scopes,
        };
        const headerStr = JSON.stringify(headerObj);
        const fullJson = `${headerStr.slice(0, -1)},"topics":[${captureTopicJsons().join(",")}]}`;
        cachedJsonBuffer = Buffer.from(fullJson);
      }
      return cachedJsonBuffer;
    };

    this._overviewSnapshot = {
      revision,
      payload,
      get jsonBuffer() {
        return buildFullJsonBuffer();
      },
      get sseFrame() {
        if (!cachedSseFrame) {
          cachedSseFrame = Buffer.concat([
            Buffer.from(`id: ${revision}\nevent: overview\ndata: `),
            buildFullJsonBuffer(),
            Buffer.from("\n\n"),
          ]);
        }
        return cachedSseFrame;
      },
    };
    return this._overviewSnapshot;
  }

  async _computeOverviewSnapshot() {
    const topicsRoot = path.join(this.peerHome, "topics");
    const wallNowMs = Date.now();

    // Fast path when watching & warm: O(1) zero-syscall hit!
    if (this._watching && this._overviewSnapshot) {
      const reconcileDue =
        wallNowMs - this._lastReconcileMs >= this.reconcileIntervalMs;
      const hasLiveState =
        this._activeTopics.size > 0 ||
        Boolean(this._cachedLocks && this._cachedLocks.length > 0);
      const activeRefreshDue =
        hasLiveState && wallNowMs - this._lastActiveRefreshMs >= 1000;
      if (
        !reconcileDue &&
        !activeRefreshDue &&
        !this._topicsDirDirty &&
        !this._metaDirty &&
        this._dirtyTopics.size === 0
      ) {
        return this._overviewSnapshot;
      }

      const toRefresh = new Set(this._dirtyTopics);
      this._dirtyTopics.clear();
      if (activeRefreshDue || reconcileDue) {
        this._lastActiveRefreshMs = wallNowMs;
        for (const activeName of this._activeTopics) {
          toRefresh.add(activeName);
        }
      }

      if (this._topicsDirDirty || reconcileDue) {
        this._topicsDirDirty = false;
        this._lastReconcileMs = wallNowMs;
        const entries = await readdirOrEmpty(topicsRoot);
        const onDisk = new Set(
          entries
            .filter((entry) => entry.isDirectory() && validTopicName(entry.name))
            .map((entry) => entry.name),
        );
        for (const cachedName of [...this._topicSummaries.keys()]) {
          if (!onDisk.has(cachedName)) {
            this._topicSummaries.delete(cachedName);
            toRefresh.delete(cachedName);
          }
        }
        for (const diskName of onDisk) {
          if (!this._topicSummaries.has(diskName)) {
            toRefresh.add(diskName);
          }
        }
      }

      if (toRefresh.size > 0) {
        await Promise.all(
          [...toRefresh].map(async (name) => {
            try {
              const record = await this._collectTopic(name);
              this._topicSummaries.set(name, record.summary);
            } catch (error) {
              if (error?.code === "TOPIC_NOT_FOUND") {
                this._topicSummaries.delete(name);
              } else {
                throw error;
              }
            }
          }),
        );
      }

      const needMeta =
        this._metaDirty ||
        reconcileDue ||
        this._cachedConfig === null ||
        this._cachedScopes === null ||
        this._cachedLocks === null;
      const needLocks =
        needMeta ||
        ((activeRefreshDue || reconcileDue) &&
          this._cachedLocks &&
          this._cachedLocks.length > 0);
      if (needMeta) {
        this._metaDirty = false;
        const [config, locks, scopes] = await Promise.all([
          this.getConfig(),
          this.getResourceLocks(),
          this.getScopes(),
        ]);
        this._cachedConfig = config;
        this._cachedLocks = locks;
        this._cachedScopes = scopes;
      } else if (needLocks) {
        this._cachedLocks = await this.getResourceLocks();
      }

      return this._buildOverviewSnapshot(
        [...this._topicSummaries.values()],
        this._cachedConfig,
        this._cachedLocks,
        this._cachedScopes,
      );
    }

    // Cold start or unwatched mode: full scan (accelerated by validated disk index when watching)
    await this._loadDiskIndexOnce();
    const entries = await readdirOrEmpty(topicsRoot);
    const topicNames = entries
      .filter((entry) => entry.isDirectory() && validTopicName(entry.name))
      .map((entry) => entry.name);

    const summariesDirStat = this._watching
      ? await statOrNull(path.join(this.peerHome, "cache", "summaries"))
      : null;
    const summariesDirMtimeMs = summariesDirStat?.mtimeMs || 0;
    const summariesSame =
      Boolean(this._diskIndexEntries) &&
      Math.abs(summariesDirMtimeMs - this._diskIndexSummariesDirMtimeMs) < 1;

    const [records, config, locks, scopes] = await Promise.all([
      this._watching
        ? Promise.all(
            topicNames.map((name) =>
              this._collectTopicWithDiskCache(name, summariesSame),
            ),
          )
        : Promise.all(topicNames.map((name) => this._collectTopic(name))),
      this.getConfig(),
      this.getResourceLocks(),
      this.getScopes(),
    ]);

    this._topicSummaries.clear();
    const nextDiskEntries = this._watching ? {} : null;
    let anyColdMiss = false;
    for (const record of records) {
      this._topicSummaries.set(record.summary.name, record.summary);
      if (nextDiskEntries) {
        if (!record.fromCache) anyColdMiss = true;
        const s = record.summary.status;
        if (s !== "running" && s !== "stalled" && s !== "deadlock") {
          nextDiskEntries[record.summary.name] = {
            dirMtimeMs: record.dirMtimeMs || 0,
            rawMtimeMs: record.rawMtimeMs || 0,
            aiMtimeMs: record.aiMtimeMs || 0,
            summary: record.summary,
          };
        }
      }
    }
    if (nextDiskEntries && (anyColdMiss || !this._diskIndexEntries)) {
      this._diskIndexEntries = nextDiskEntries;
      this._diskIndexSummariesDirMtimeMs = summariesDirMtimeMs;
      this._scheduleSaveDiskIndex(nextDiskEntries, summariesDirMtimeMs);
    }
    this._cachedConfig = config;
    this._cachedLocks = locks;
    this._cachedScopes = scopes;
    this._topicsDirDirty = false;
    this._metaDirty = false;
    this._dirtyTopics.clear();
    this._lastReconcileMs = wallNowMs;
    this._lastActiveRefreshMs = wallNowMs;

    return this._buildOverviewSnapshot(
      records.map((record) => record.summary),
      config,
      locks,
      scopes,
    );
  }

  async getOverviewSnapshot() {
    if (this._overviewInFlight) return this._overviewInFlight;
    this._overviewInFlight = this._computeOverviewSnapshot().finally(() => {
      this._overviewInFlight = null;
    });
    return this._overviewInFlight;
  }

  async getOverview() {
    const snapshot = await this.getOverviewSnapshot();
    return snapshot.payload;
  }

  async getTopic(topic) {
    const record = await this._collectTopic(topic, { details: true });
    const boardRoot = await this.resolveRootTopic(topic);
    const board = await readBoard(path.join(this.peerHome, "topics", boardRoot));
    return {
      topic: record.summary,
      task: record.task,
      plan: record.plan,
      turns: record.turns,
      rounds: record.rounds,
      boardEntries: board.posts,
      boardTasks: board.tasks,
    };
  }

  async resolveRootTopic(topic) {
    let current = topic;
    const visited = new Set([topic]);
    for (let depth = 0; depth < ORCH_MAX_DEPTH; depth += 1) {
      const parent = trimOrNull(
        await readText(path.join(this.topicDir(current), "parent")),
      );
      if (!parent || !validTopicName(parent) || visited.has(parent)) break;
      const parentStat = await statOrNull(this.topicDir(parent));
      if (!parentStat?.isDirectory()) break;
      visited.add(parent);
      current = parent;
    }
    return current;
  }

  async collectFamilyNames(rootTopic, rootSummary) {
    let nameSet;
    const parentByName = new Map();

    // O(1)-syscall fast path: reuse in-memory _topicSummaries when populated & clean!
    if (this._topicSummaries.size > 0 && !this._topicsDirDirty) {
      nameSet = new Set(this._topicSummaries.keys());
      for (const [name, item] of this._topicSummaries.entries()) {
        if (name === rootTopic) {
          parentByName.set(name, null);
        } else {
          const p = item.parent;
          parentByName.set(name, p && validTopicName(p) ? p : null);
        }
      }
    } else {
      const topicsRoot = path.join(this.peerHome, "topics");
      const entries = await readdirOrEmpty(topicsRoot);
      const names = entries
        .filter((entry) => entry.isDirectory() && validTopicName(entry.name))
        .map((entry) => entry.name);
      nameSet = new Set(names);
      await Promise.all(
        names.map(async (name) => {
          if (name === rootTopic) {
            parentByName.set(name, null);
            return;
          }
          const parent = trimOrNull(
            await readText(path.join(this.topicDir(name), "parent")),
          );
          parentByName.set(name, parent && validTopicName(parent) ? parent : null);
        }),
      );
    }
    const childrenByParent = new Map();
    const addChild = (parent, child) => {
      if (!parent || !child || parent === child) return;
      if (!childrenByParent.has(parent)) childrenByParent.set(parent, new Set());
      childrenByParent.get(parent).add(child);
    };
    for (const [name, parent] of parentByName) {
      if (parent) addChild(parent, name);
    }
    for (const branch of rootSummary.branches || []) {
      if (nameSet.has(branch)) addChild(rootTopic, branch);
    }
    const family = new Set([rootTopic]);
    const queue = [rootTopic];
    while (queue.length) {
      const current = queue.shift();
      for (const child of childrenByParent.get(current) || []) {
        if (family.has(child)) continue;
        family.add(child);
        queue.push(child);
      }
    }
    return [...family].sort((left, right) => {
      if (left === rootTopic) return -1;
      if (right === rootTopic) return 1;
      return left.localeCompare(right);
    });
  }

  async _collectOrchestrationNode(record, context) {
    const { summary, dir, logNames, latestLogName } = record;
    const { rootTopic, nowMs } = context;
    const name = summary.name;
    const label = orchestrationLabel(name, rootTopic);
    const isRunning = summary.status === "running" || summary.status === "stalled";
    const [usageText, taskText] = await Promise.all([
      readText(path.join(dir, "usage.jsonl")),
      readText(path.join(dir, "task")),
    ]);
    const usageEntries = parseUsageEntries(usageText);
    const model =
      [...usageEntries].reverse().find((entry) => entry.model)?.model || null;

    const rawRounds = await Promise.all(
      logNames.map(async (logFile, index) => {
        const base = path.join(dir, "raw", logFile);
        const [logStat, answerStat, errStat, quotaStat] = await Promise.all([
          statOrNull(base),
          statOrNull(`${base}.answer`),
          statOrNull(`${base}.err`),
          statOrNull(`${base}.quota`),
        ]);
        const endCandidates = [
          logStat?.mtimeMs,
          answerStat?.mtimeMs,
          errStat?.mtimeMs,
        ].filter(Number.isFinite);
        const mtimeMs = endCandidates.length ? Math.max(...endCandidates) : null;
        let startMs = null;
        let endMs = null;
        if (Number.isFinite(mtimeMs)) {
          endMs = Math.round(mtimeMs);
          const birth = Number.isFinite(logStat?.birthtimeMs)
            ? Math.round(logStat.birthtimeMs)
            : null;
          startMs = birth !== null && birth > 0 && birth <= endMs ? birth : endMs - 1000;
          if (endMs - startMs < 1000) startMs = endMs - 1000;
        }
        return {
          round: Number.parseInt(logFile, 10) || index + 1,
          logFile,
          startMs,
          endMs,
          hasError: Boolean(errStat?.isFile() && errStat.size > 0),
          hasAnswerFile: Boolean(answerStat?.isFile()),
          hasAnswer: Boolean(answerStat?.isFile() && answerStat.size > 0),
          hasQuota: Boolean(quotaStat?.isFile()),
        };
      }),
    );
    const rawByRound = new Map(rawRounds.map((round) => [round.round, round]));
    const latestRound = rawRounds.at(-1)?.round ?? null;
    const spans = [];
    const validUsage = usageEntries.filter((entry) =>
      Number.isFinite(entry.timeMs),
    );

    if (validUsage.length > 0) {
      validUsage.forEach((entry, index) => {
        const round = entry.turn > 0 ? entry.turn : index + 1;
        const roundMeta = rawByRound.get(round);
        let status = "done";
        if (roundMeta?.hasError) status = "error";
        else if (roundMeta?.hasQuota) status = "fallback";
        const durationMs = Math.max(0, entry.durationMs);
        const endMs = entry.timeMs;
        spans.push({
          round,
          agent: entry.agent,
          model: entry.model,
          startMs: endMs - durationMs,
          endMs,
          status,
          tokens: entry.totalTokens,
          costUsd: entry.costUsd,
          logFile: roundMeta?.logFile || latestLogName || null,
          estimated: false,
        });
      });
    } else if (
      rawRounds.some(
        (round) =>
          Number.isFinite(round.startMs) && Number.isFinite(round.endMs),
      )
    ) {
      for (const round of rawRounds) {
        if (!Number.isFinite(round.startMs) || !Number.isFinite(round.endMs)) {
          continue;
        }
        let status = "done";
        if (round.hasError || (round.hasAnswerFile && !round.hasAnswer)) {
          status = "error";
        } else if (!round.hasAnswerFile) {
          status = isRunning && round.round === latestRound ? "running" : "error";
        } else if (round.hasQuota) {
          status = "fallback";
        }
        spans.push({
          round: round.round,
          agent: summary.agent || null,
          model,
          startMs: round.startMs,
          endMs: round.endMs,
          status,
          tokens: 0,
          costUsd: 0,
          logFile: round.logFile,
          estimated: true,
        });
      }
    } else {
      const transcriptTurns = parseTranscript(
        await readText(path.join(dir, "transcript.md")),
      );
      const timedTurns = transcriptTurns
        .map((turn, index) => ({
          index,
          timeMs: parseTimestampMs(turn.timestamp),
        }))
        .filter((turn) => turn.timeMs !== null);
      if (timedTurns.length > 0) {
        for (let index = 0; index < timedTurns.length; index += 1) {
          const current = timedTurns[index];
          const next = timedTurns[index + 1];
          const startMs = current.timeMs;
          let endMs = next && next.timeMs > startMs ? next.timeMs : startMs + 1000;
          if (endMs - startMs < 1000) endMs = startMs + 1000;
          spans.push({
            round: current.index + 1,
            agent: summary.agent || null,
            model,
            startMs,
            endMs,
            status: "done",
            tokens: 0,
            costUsd: 0,
            logFile: latestLogName || null,
            estimated: true,
          });
        }
      } else if (summary.session !== "anchor") {
        const updatedMs = parseTimestampMs(summary.updatedAt);
        if (updatedMs !== null) {
          spans.push({
            round: Math.max(1, summary.turns || 1),
            agent: summary.agent || null,
            model,
            startMs: updatedMs - 1000,
            endMs: updatedMs,
            status: "done",
            tokens: 0,
            costUsd: 0,
            logFile: latestLogName || null,
            estimated: true,
          });
        }
      }
    }

    if (isRunning) {
      const elapsedSec = Number.isFinite(summary.running?.elapsedSec)
        ? Math.max(0, summary.running.elapsedSec)
        : 0;
      const endMs = nowMs;
      const startMs = nowMs - Math.round(elapsedSec * 1000);
      spans.push({
        round: Math.max(1, summary.turns || 1),
        agent: summary.agent || null,
        model,
        startMs,
        endMs,
        status: "running",
        tokens: 0,
        costUsd: 0,
        logFile: latestLogName || null,
        estimated: false,
        active: true,
      });
    }

    const timeline = spans.map((span, index) => ({
      id: span.active ? `${name}:active` : `${name}:${span.round}:${index}`,
      topic: name,
      label: span.active ? `${label} · 运行中` : `${label} · R${span.round}`,
      round: span.round,
      agent: span.agent || summary.agent || null,
      model: span.model || model || null,
      startMs: span.startMs,
      endMs: span.endMs,
      durationMs: Math.max(0, span.endMs - span.startMs),
      status: span.status,
      tokens: span.tokens,
      costUsd: span.costUsd,
      logFile: span.logFile,
      estimated: Boolean(span.estimated),
    }));

    let startMs = null;
    let endMs = null;
    for (const item of timeline) {
      const start = Math.min(item.startMs, item.endMs);
      const end = Math.max(item.startMs, item.endMs);
      if (startMs === null || start < startMs) startMs = start;
      if (endMs === null || end > endMs) endMs = end;
    }
    const hasError =
      summary.status === "failed" ||
      rawRounds.some((round) => round.hasError) ||
      timeline.some((item) => item.status === "error");
    const parent =
      name === rootTopic
        ? null
        : summary.parent && validTopicName(summary.parent) && summary.parent !== name
          ? summary.parent
          : rootTopic;

    const node = {
      name,
      label,
      parent,
      role: name === rootTopic ? "root" : "branch",
      agent: summary.agent,
      model,
      status: summary.status,
      peerState: summary.peerState,
      goal: summary.goal,
      task: trimOrNull(taskText),
      summary: summary.summary,
      turns: summary.turns,
      durationMs:
        startMs !== null && endMs !== null ? Math.max(0, endMs - startMs) : 0,
      startAt: startMs !== null ? isoOrNull(startMs) : null,
      endAt: endMs !== null ? isoOrNull(endMs) : null,
      updatedAt: summary.updatedAt,
      worktreeBranch: summary.worktreeBranch,
      mergedAt: summary.mergedAt,
      closedAt: summary.closedAt,
      quotaFallbackCount: summary.quotaFallbackCount,
      isRunning,
      runningElapsedSec: isRunning ? (summary.running?.elapsedSec ?? null) : null,
      usage: summary.usage,
      taskIds: [],
      postCount: 0,
      hasError,
    };
    return { node, timeline };
  }

  async getOrchestration(topic) {
    assertTopicName(topic);
    const requestedRecord = await this._collectTopic(topic);
    const rootTopic = await this.resolveRootTopic(topic);
    const rootRecord =
      rootTopic === topic ? requestedRecord : await this._collectTopic(rootTopic);
    const rootSummary = rootRecord.summary;
    const familyNames = await this.collectFamilyNames(rootTopic, rootSummary);
    if (!familyNames.includes(topic)) familyNames.push(topic);

    const records = await Promise.all(
      familyNames.map(async (name) => {
        if (name === topic) return requestedRecord;
        if (name === rootTopic) return rootRecord;
        try {
          return await this._collectTopic(name);
        } catch {
          return null;
        }
      }),
    );
    const validRecords = records.filter(Boolean);

    const rootDir = rootRecord.dir;
    const [planText, board, artifacts] = await Promise.all([
      rootSummary.hasPlan ? readText(path.join(rootDir, "plan.md")) : null,
      readBoard(rootDir),
      collectArtifacts(rootDir),
    ]);
    const plan = parsePlanMarkdown(planText);

    const nowMs = this.nowMs();
    const details = await Promise.all(
      validRecords.map((record) =>
        this._collectOrchestrationNode(record, { rootTopic, nowMs }),
      ),
    );
    const nodes = details.map((item) => item.node);
    const nodeNames = new Set(nodes.map((node) => node.name));

    for (const node of nodes) {
      node.taskIds = board.tasks
        .filter((task) => task.owner === node.name)
        .map((task) => task.id);
      node.postCount = board.posts.filter(
        (post) => post.topic === node.name || post.from === node.name,
      ).length;
    }

    const timeline = details
      .flatMap((item) => item.timeline)
      .sort(
        (left, right) =>
          left.startMs - right.startMs ||
          left.endMs - right.endMs ||
          left.topic.localeCompare(right.topic) ||
          left.round - right.round ||
          left.id.localeCompare(right.id),
      );

    const boardTicks = board.posts.map((post) => ({
      seq: post.seq,
      timeMs: parseTimestampMs(post.time),
      time: post.time ?? null,
      topic: post.topic ?? null,
      author: post.from ?? null,
      kind: post.kind ?? null,
      taskId: post.taskId ?? null,
      replyTo: post.replyTo ?? null,
      preview: compactPreview(post.text, 120),
    }));

    const branchNodes = nodes.filter((node) => node.role === "branch");
    const branchCount = branchNodes.length;
    const runningCount = nodes.filter((node) => node.isRunning).length;
    const deadlockCount = nodes.filter((node) => node.status === "deadlock").length;
    const failedStatusCount = nodes.filter((node) => node.status === "failed").length;
    const failedCount = nodes.filter(
      (node) => node.status === "failed" || node.status === "deadlock",
    ).length;
    const mergedCount = branchNodes.filter(
      (node) => Boolean(node.mergedAt) || node.status === "merged",
    ).length;
    const postsCount = board.posts.length;
    const tasksTotal = board.tasks.length;
    const tasksDone = board.tasks.filter((task) =>
      TASK_DONE_STATUSES.has(task.status),
    ).length;
    const hasConvergePost = board.posts.some(isConvergePost);
    const branchDone = (node) =>
      Boolean(
        node.mergedAt ||
          node.closedAt ||
          node.status === "merged" ||
          BRANCH_DONE_PEER_STATES.has(node.peerState),
      );
    const converged =
      hasConvergePost || (branchCount > 0 && branchNodes.every(branchDone));
    const peakConcurrency = computePeakConcurrency(timeline);
    const medianBranchDurationMs = median(
      branchNodes.map((node) => node.durationMs),
    );
    const usage = aggregateUsage(nodes);
    const goal = rootSummary.goal || requestedRecord.summary.goal || null;
    const summaryText =
      rootSummary.summary || requestedRecord.summary.summary || null;

    let timeStartMs = null;
    let timeEndMs = null;
    const includeTime = (value) => {
      if (!Number.isFinite(value)) return;
      if (timeStartMs === null || value < timeStartMs) timeStartMs = value;
      if (timeEndMs === null || value > timeEndMs) timeEndMs = value;
    };
    for (const item of timeline) {
      includeTime(item.startMs);
      includeTime(item.endMs);
    }
    for (const tick of boardTicks) includeTime(tick.timeMs);
    if (timeStartMs === null) {
      timeStartMs = nowMs;
      timeEndMs = nowMs;
    }
    const timeWindow = {
      startMs: timeStartMs,
      endMs: timeEndMs,
      durationMs: Math.max(0, timeEndMs - timeStartMs),
    };

    const markerText = [
      goal,
      summaryText,
      ...board.posts
        .filter((post) => post.kind === "contract")
        .map((post) => post.text),
    ]
      .filter(Boolean)
      .join("\n");
    const hasAsyncMarker =
      markerText.includes("--async") || /task\s+split/i.test(markerText);
    let mode = "solo";
    if (board.tasks.length > 0 || hasAsyncMarker) mode = "discuss_async";
    else if (board.posts.length > 0 || rootTopic.startsWith("discuss-")) mode = "discuss";
    else if (rootTopic.startsWith("spawn-")) mode = "spawn";
    else if (plan.nodes.length > 0) mode = "plan";
    else if (branchCount > 0 || (rootSummary.branches || []).length > 0) mode = "fork";

    const anyProgress = nodes.some(
      (node) =>
        node.turns > 0 ||
        (node.usage && node.usage.turns > 0) ||
        ["merged", "unmerged", "failed", "deadlock"].includes(node.status),
    );
    const openTaskCount = board.tasks.filter(
      (task) => task.status === "open" || task.status === "claimed",
    ).length;
    const unmergedBranches = branchNodes.filter(
      (node) => !node.mergedAt && !node.closedAt,
    ).length;

    const stages = [];
    if (branchCount > 0) {
      stages.push({
        key: "dispatch",
        label: STAGE_LABELS.dispatch,
        status: "done",
        detail: `已分发 ${branchCount} 个分支`,
      });
    } else if (tasksTotal > 0) {
      stages.push({
        key: "dispatch",
        label: STAGE_LABELS.dispatch,
        status: "done",
        detail: `异步任务池 ${tasksTotal} 项`,
      });
    } else if (runningCount > 0) {
      stages.push({
        key: "dispatch",
        label: STAGE_LABELS.dispatch,
        status: "active",
        detail: "单话题执行中",
      });
    } else if (anyProgress) {
      stages.push({
        key: "dispatch",
        label: STAGE_LABELS.dispatch,
        status: "done",
        detail: "单话题执行",
      });
    } else {
      stages.push({
        key: "dispatch",
        label: STAGE_LABELS.dispatch,
        status: "idle",
        detail: "单话题，尚无调度",
      });
    }

    if (deadlockCount > 0) {
      stages.push({
        key: "execute",
        label: STAGE_LABELS.execute,
        status: "error",
        detail: `死锁 ${deadlockCount}${failedStatusCount ? ` · 失败 ${failedStatusCount}` : ""}`,
      });
    } else if (failedStatusCount > 0) {
      stages.push({
        key: "execute",
        label: STAGE_LABELS.execute,
        status: "warning",
        detail: `${failedStatusCount} 个节点失败 · ${runningCount} 运行`,
      });
    } else if (runningCount > 0) {
      stages.push({
        key: "execute",
        label: STAGE_LABELS.execute,
        status: "active",
        detail: `${runningCount} 个节点运行中 · 共 ${nodes.length} 节点`,
      });
    } else if (anyProgress) {
      stages.push({
        key: "execute",
        label: STAGE_LABELS.execute,
        status: "done",
        detail: `已执行 ${nodes.length} 个节点${mergedCount ? ` · 已合并 ${mergedCount}` : ""}`,
      });
    } else {
      stages.push({
        key: "execute",
        label: STAGE_LABELS.execute,
        status: "idle",
        detail: "等待执行",
      });
    }

    if (postsCount === 0 && tasksTotal === 0) {
      stages.push({
        key: "board",
        label: STAGE_LABELS.board,
        status: "idle",
        detail: "无黑板记录",
      });
    } else if (converged) {
      stages.push({
        key: "board",
        label: STAGE_LABELS.board,
        status: "done",
        detail: `${postsCount} 帖 · 任务 ${tasksDone}/${tasksTotal} · 已收敛`,
      });
    } else if (runningCount > 0 || openTaskCount > 0) {
      stages.push({
        key: "board",
        label: STAGE_LABELS.board,
        status: "active",
        detail: `${postsCount} 帖 · 任务 ${tasksDone}/${tasksTotal} · 进行中`,
      });
    } else {
      stages.push({
        key: "board",
        label: STAGE_LABELS.board,
        status: "warning",
        detail: `${postsCount} 帖 · 任务 ${tasksDone}/${tasksTotal} · 未收敛`,
      });
    }

    if (converged) {
      stages.push({
        key: "converge",
        label: STAGE_LABELS.converge,
        status: "done",
        detail: tasksTotal > 0 ? `已收敛 · 任务 ${tasksDone}/${tasksTotal}` : "已收敛",
      });
    } else if (deadlockCount > 0) {
      stages.push({
        key: "converge",
        label: STAGE_LABELS.converge,
        status: "error",
        detail: `${deadlockCount} 个节点死锁，无法收敛`,
      });
    } else if (failedStatusCount > 0) {
      stages.push({
        key: "converge",
        label: STAGE_LABELS.converge,
        status: "warning",
        detail: `${failedStatusCount} 个节点失败，待恢复`,
      });
    } else if (runningCount > 0) {
      stages.push({
        key: "converge",
        label: STAGE_LABELS.converge,
        status: "active",
        detail: "执行中，等待收敛",
      });
    } else if (unmergedBranches > 0) {
      stages.push({
        key: "converge",
        label: STAGE_LABELS.converge,
        status: "warning",
        detail: `尚有 ${unmergedBranches} 个分支未合并`,
      });
    } else {
      stages.push({
        key: "converge",
        label: STAGE_LABELS.converge,
        status: "idle",
        detail: "等待收敛",
      });
    }

    const edges = [];
    const edgeIds = new Set();
    const addEdge = (edge) => {
      if (
        !edge.from ||
        !edge.to ||
        edge.from === edge.to ||
        !nodeNames.has(edge.from) ||
        !nodeNames.has(edge.to) ||
        edgeIds.has(edge.id)
      ) {
        return;
      }
      edgeIds.add(edge.id);
      edges.push({
        id: edge.id,
        from: edge.from,
        to: edge.to,
        kind: edge.kind,
        label: edge.label || "",
        active: Boolean(edge.active),
      });
    };
    const resolveNode = (value) => {
      const text = trimOrNull(value);
      return text && nodeNames.has(text) ? text : null;
    };
    const resolvePostNode = (post) =>
      post ? resolveNode(post.topic) || resolveNode(post.from) : null;

    for (const node of nodes) {
      if (node.role === "root") continue;
      const parentName = resolveNode(node.parent) || rootTopic;
      addEdge({
        id: `dispatch:${parentName}->${node.name}`,
        from: parentName,
        to: node.name,
        kind: "dispatch",
        label: node.task ? compactPreview(node.task, 48) : "branch",
        active: node.isRunning,
      });
    }

    const taskById = new Map(board.tasks.map((task) => [task.id, task]));
    for (const task of board.tasks) {
      const owner = resolveNode(task.owner);
      if (!owner) continue;
      let from = rootTopic;
      if (task.parentId !== null && task.parentId !== undefined) {
        const parentTask = taskById.get(task.parentId);
        const parentOwner = parentTask ? resolveNode(parentTask.owner) : null;
        if (parentOwner) from = parentOwner;
      }
      if (from === owner) from = rootTopic;
      addEdge({
        id: `task:${task.id}`,
        from,
        to: owner,
        kind: "board_task",
        label: `#${task.id} ${compactPreview(task.title, 40)}`.trim(),
        active: task.status === "claimed",
      });
    }

    const postBySeq = new Map(board.posts.map((post) => [post.seq, post]));
    const replyPairs = new Map();
    for (const post of board.posts) {
      if (post.replyTo === null || post.replyTo === undefined) continue;
      const original = postBySeq.get(post.replyTo);
      const from = resolvePostNode(original);
      const to = resolvePostNode(post);
      if (!from || !to || from === to) continue;
      const key = `${from}->${to}`;
      const info = replyPairs.get(key) || { count: 0 };
      info.count += 1;
      replyPairs.set(key, info);
    }
    for (const [key, info] of replyPairs) {
      const separator = key.indexOf("->");
      const from = key.slice(0, separator);
      const to = key.slice(separator + 2);
      addEdge({
        id: `post:${key}`,
        from,
        to,
        kind: "board_post",
        label: `reply ×${info.count}`,
        active: false,
      });
    }
    for (const post of board.posts) {
      if (post.taskId === null || post.taskId === undefined) continue;
      const task = taskById.get(post.taskId);
      const owner = task ? resolveNode(task.owner) : null;
      if (!owner) continue;
      const from = resolvePostNode(post) || rootTopic;
      if (from === owner || from === rootTopic) continue;
      addEdge({
        id: `post_task:${post.taskId}:${from}->${owner}`,
        from,
        to: owner,
        kind: "board_post",
        label: `#${post.taskId}`,
        active: task.status === "claimed",
      });
    }

    for (const node of branchNodes) {
      if (node.mergedAt) {
        addEdge({
          id: `merge:${node.name}`,
          from: node.name,
          to: rootTopic,
          kind: "merge",
          label: "merged",
          active: false,
        });
      }
    }
    if (hasConvergePost) {
      for (const node of branchNodes) {
        addEdge({
          id: `converge:${node.name}`,
          from: node.name,
          to: rootTopic,
          kind: "converge",
          label: "converge",
          active: false,
        });
      }
    }
    for (const planNode of plan.nodes || []) {
      const target = trimOrNull(planNode.node);
      if (!target) continue;
      const deps = String(planNode.deps ?? "")
        .split(/[,，;；\s]+/)
        .map((dep) => dep.trim())
        .filter(
          (dep) =>
            dep &&
            dep !== "-" &&
            dep !== "—" &&
            dep !== "无" &&
            dep.toLowerCase() !== "none",
        );
      for (const dep of deps) {
        const id = `plan:${dep}->${target}`;
        if (edgeIds.has(id)) continue;
        edgeIds.add(id);
        edges.push({
          id,
          from: dep,
          to: target,
          kind: "plan_dep",
          label: `${dep} → ${target}`,
          active: false,
        });
      }
    }

    return {
      generatedAt: this.nowIso(),
      requestedTopic: topic,
      rootTopic,
      mode,
      goal,
      summaryText,
      stages,
      metrics: {
        nodeCount: nodes.length,
        branchCount,
        runningCount,
        failedCount,
        mergedCount,
        peakConcurrency,
        wallDurationMs: timeWindow.durationMs,
        medianBranchDurationMs,
        postsCount,
        tasksTotal,
        tasksDone,
        converged,
        usage,
      },
      timeWindow,
      nodes,
      edges,
      timeline,
      boardTicks,
      board: {
        source: board.source,
        head: board.head,
        counts: board.counts,
        posts: board.posts,
        tasks: board.tasks,
      },
      plan,
      artifacts,
    };
  }

  async getOrchestrationSnapshot(topic) {
    assertTopicName(topic);
    if (
      this._watching &&
      this._overviewSnapshot &&
      this._orchCache.has(topic)
    ) {
      const cached = this._orchCache.get(topic);
      const memberTouched = cached.memberNames.some(
        (name) => this._dirtyTopics.has(name) || this._activeTopics.has(name),
      );
      if (!memberTouched) {
        return cached;
      }
    }
    const payload = await this.getOrchestration(topic);
    const jsonBuffer = Buffer.from(JSON.stringify(payload));
    const entry = {
      revision: this._revision,
      memberNames: payload.nodes.map((node) => node.name),
      payload,
      jsonBuffer,
    };
    if (this._watching) {
      if (this._orchCache.size >= 24) {
        const oldestKey = this._orchCache.keys().next().value;
        this._orchCache.delete(oldestKey);
      }
      this._orchCache.set(topic, entry);
    }
    return entry;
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

    const mode = options.mode === "raw" ? "raw" : "parsed";
    const limit = Math.max(0, Math.min(5000, Number(options.limit ?? 400) || 0));
    const agent = detectAgent(file);

    // Small-tail fast path: for small `limit` queries (e.g. limit=1..10), read only
    // the trailing 64KB first instead of parsing 2MB of historical NDJSON!
    const windows =
      mode === "parsed" && limit > 0 && limit <= 10 && stat.size > 64 * 1024
        ? [64 * 1024, 2 * 1024 * 1024]
        : [2 * 1024 * 1024];

    let buffer;
    let slicedHead = false;
    let parser;
    let parsed;
    let flushedEvents = [];

    for (let wIdx = 0; wIdx < windows.length; wIdx += 1) {
      const maxWindow = windows[wIdx];
      slicedHead = false;
      if (stat.size > maxWindow) {
        const fh = await fs.open(filePath, "r");
        try {
          const tmp = Buffer.allocUnsafe(maxWindow);
          const { bytesRead } = await fh.read(tmp, 0, maxWindow, stat.size - maxWindow);
          const rawSlice = tmp.subarray(0, bytesRead);
          const firstNl = rawSlice.indexOf(0x0a);
          buffer = firstNl >= 0 ? rawSlice.subarray(firstNl + 1) : rawSlice;
          slicedHead = true;
        } finally {
          await fh.close();
        }
      } else {
        buffer = await fs.readFile(filePath);
      }

      parser = new IncrementalLogParser({
        agent,
        file,
        offset: stat.size - buffer.length,
      });
      parsed = parser.push(buffer);
      flushedEvents = parsed.events;
      if (parser.remainder.length > 0) {
        const tailFlush = new IncrementalLogParser({
          agent,
          file,
          offset: parsed.nextOffset,
          seqStart: parser.nextSeq,
        }).push(Buffer.concat([parser.remainder, Buffer.from("\n")]));
        if (tailFlush.events.length > 0) {
          flushedEvents = [...parsed.events, ...tailFlush.events];
        }
      }
      if (flushedEvents.length >= limit || wIdx === windows.length - 1) {
        break;
      }
    }

    const allEvents = mode === "parsed" ? flushedEvents : [];
    const events = limit === 0 ? [] : allEvents.slice(-limit);

    return {
      payload: {
        topic,
        file,
        offset: parsed.nextOffset,
        bytes: stat.size,
        truncated: slicedHead || allEvents.length > events.length,
        events,
        rawTail: buffer.toString("utf8").slice(-RAW_TAIL_CHARS),
      },
      parser,
      buffer,
      readOffset: stat.size,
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

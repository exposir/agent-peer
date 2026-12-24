// [INPUT]: 依赖 node:child_process、node:fs、node:fs/promises、node:path 与 ./store-parsers.mjs 的 integerOrNull
// [OUTPUT]: 导出 createProcInspector（kill(pid,0)+lstart 缓存零 fork 存活探测）、normalizeProcInspector 与 normalizeInspection
// [POS]: dashboard/src 的操作系统进程存活与子进程树采样层，屏蔽 ps/lsof 平台差异并消灭热路径子进程开销
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { integerOrNull } from "./store-parsers.mjs";

const execFileAsync = promisify(execFile);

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

export function normalizeSpaces(value) {
  return String(value ?? "").trim().replace(/\s+/g, " ");
}

export function normalizeInspection(result) {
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

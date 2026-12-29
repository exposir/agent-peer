// [INPUT]: 依赖 node:child_process、node:fs/promises、./peer-store.mjs 的 PeerStore 与 isPeerScriptCommand
// [OUTPUT]: 导出 OpsError、detectPeerSh、clearDeadlock、clearDeadlocks（排除 Ensemble 托管话题）、stopRound、killChild、runGcPreview 与 runGcExecute
// [POS]: dashboard/src 的受控运维写操作执行层，在校验锁归属与进程命令行指纹后执行解锁、停轮次、杀子进程与 GC
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import { statSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  PeerStore,
  isEnsembleManagedTopicName,
  isPeerScriptCommand,
  validTopicName,
} from "./peer-store.mjs";

export class OpsError extends Error {
  constructor(message, statusCode = 500, code = "OPS_ERROR") {
    super(message);
    this.name = "OpsError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

const ROUND_TOKEN_RE = /^[A-Za-z0-9._-]+$/;

function validExecutable(filePath) {
  try {
    return Boolean(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function commandOnPath() {
  for (const name of ["peer-bin", "peer.sh"]) {
    try {
      const output = execFileSync(
        process.platform === "win32" ? "where" : "which",
        [name],
        {
          encoding: "utf8",
          timeout: 3000,
          stdio: ["ignore", "pipe", "ignore"],
        },
      ).trim();
      const found = output.split(/\r?\n/).find(Boolean);
      if (found) return found;
    } catch {
      // try next candidate
    }
  }
  return null;
}

export function detectPeerSh(options = {}) {
  const env = options.env || process.env;
  if (env.PEER_SH) return path.resolve(env.PEER_SH);

  const home = options.homeDir || os.homedir();
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..");
  const candidates = [
    path.join(repoRoot, "scripts", "peer-shim.sh"),
    path.join(repoRoot, "bin", "peer-bin"),
    path.join(home, ".local", "bin", "peer-bin"),
    path.join(home, "ai-home", "repos", "harness", "skills", "peer", "scripts", "peer.sh"),
    path.join(home, ".agents", "skills", "peer", "scripts", "peer.sh"),
    path.join(home, ".codex", "skills", "peer", "scripts", "peer.sh"),
    path.join(home, ".gemini", "config", "skills", "peer", "scripts", "peer.sh"),
    path.join(home, ".claude", "skills", "peer", "scripts", "peer.sh"),
    path.join(home, ".peer", "peer.sh"),
  ];
  return candidates.find(validExecutable) || commandOnPath();
}

function appendLimited(current, chunk, limit = 1024 * 1024) {
  const next = current + String(chunk);
  return next.length <= limit ? next : next.slice(-limit);
}

async function runPeerGc(args, options = {}) {
  const peerHome = path.resolve(
    options.peerHome ||
      process.env.PEER_HOME ||
      path.join(os.homedir(), ".peer"),
  );
  const peerSh = options.peerSh || detectPeerSh({ env: options.env });
  if (!peerSh || !validExecutable(peerSh)) {
    return {
      ok: false,
      exitCode: null,
      output: `peer.sh not found${peerSh ? ` at ${peerSh}` : ""}`,
    };
  }

  return new Promise((resolve) => {
    let output = "";
    let settled = false;
    let timedOut = false;
    const child = spawn(peerSh, args, {
      env: { ...process.env, ...(options.env || {}), PEER_HOME: peerHome },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => {
        if (!settled) child.kill("SIGKILL");
      }, 1000).unref();
    }, options.timeoutMs ?? 30_000);
    timer.unref();

    child.stdout.on("data", (chunk) => {
      output = appendLimited(output, chunk);
    });
    child.stderr.on("data", (chunk) => {
      output = appendLimited(output, chunk);
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: false,
        exitCode: null,
        output: appendLimited(output, error.message),
      });
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: code === 0 && !timedOut,
        exitCode: code,
        output: appendLimited(
          output,
          timedOut
            ? `\npeer.sh timed out${signal ? ` (${signal})` : ""}`
            : "",
        ),
      });
    });
  });
}

export function runGcPreview(options = {}) {
  return runPeerGc(["gc"], options);
}

export function runGcExecute(options = {}) {
  return runPeerGc(["gc", "--yes"], options);
}

function positivePid(value) {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const numeric = Number(value.trim());
    return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
  }
  return null;
}

async function processForPid(store, pid) {
  const numeric = positivePid(pid);
  if (!numeric) {
    throw new OpsError("pid must be a positive integer", 400, "INVALID_PID");
  }
  const process = await store.inspectProcess(numeric);
  if (!process || process.zombie) {
    throw new OpsError(`process ${numeric} is not alive`, 409, "PROCESS_GONE");
  }
  return { pid: numeric, process };
}

function commandTargetsTopic(command, topic) {
  if (!String(command).includes(topic)) {
    if (/\b(?:ask|say)\b/.test(String(command))) {
      throw new OpsError(
        "peer.sh command does not target this topic",
        409,
        "TOPIC_MISMATCH",
      );
    }
  }
  return true;
}

function sendSignal(kill, pid, signal) {
  try {
    const result = kill(pid, signal);
    if (result === false) {
      throw new Error("signal delivery returned false");
    }
  } catch (error) {
    if (error.code === "ESRCH") {
      throw new OpsError(`process ${pid} no longer exists`, 409, "PROCESS_GONE");
    }
    throw new OpsError(
      `failed to signal process ${pid}: ${error.message}`,
      500,
      "SIGNAL_FAILED",
    );
  }
}

function signaler(signalProcess) {
  return signalProcess || ((pid, signal) => process.kill(pid, signal));
}

function injectedSignaler(options) {
  return (
    options.signalProcess ||
    options.killProcess ||
    (typeof options.kill === "function" ? options.kill : null)
  );
}

export async function stopRound(options = {}) {
  const topic = options.topic;
  if (!validTopicName(topic)) {
    throw new OpsError("invalid topic", 400, "INVALID_TOPIC");
  }
  if (isEnsembleManagedTopicName(topic)) {
    throw new OpsError(`topic not found: ${topic}`, 404, "TOPIC_NOT_FOUND");
  }
  const store =
    options.store ||
    new PeerStore({
      peerHome: options.peerHome,
      procInspector: options.procInspector,
    });
  const detail = await store.getTopic(topic);
  const running = detail.topic.running;
  if (!running) {
    throw new OpsError("topic has no active peer.sh round", 409, "NOT_RUNNING");
  }

  const { pid, process: inspection } = await processForPid(store, running.pid);
  if (inspection.zombie || !isPeerScriptCommand(inspection.command)) {
    throw new OpsError(
      `pid ${pid} is not an active peer.sh process`,
      409,
      "NOT_PEER_PROCESS",
    );
  }
  commandTargetsTopic(inspection.command, topic);
  sendSignal(signaler(injectedSignaler(options)), pid, "SIGTERM");
  return {
    ok: true,
    pid,
    message: `sent SIGTERM to peer.sh pid ${pid}`,
  };
}

export async function killChild(options = {}) {
  const topic = options.topic;
  const pid = positivePid(options.pid);
  if (!validTopicName(topic)) {
    throw new OpsError("invalid topic", 400, "INVALID_TOPIC");
  }
  if (isEnsembleManagedTopicName(topic)) {
    throw new OpsError(`topic not found: ${topic}`, 404, "TOPIC_NOT_FOUND");
  }
  if (!pid) {
    throw new OpsError("pid must be a positive integer", 400, "INVALID_PID");
  }
  const store =
    options.store ||
    new PeerStore({
      peerHome: options.peerHome,
      procInspector: options.procInspector,
    });
  const detail = await store.getTopic(topic);
  const running = detail.topic.running;
  if (!running) {
    throw new OpsError("topic has no active round", 409, "NOT_RUNNING");
  }
  if (pid === running.pid || pid === running.sid) {
    throw new OpsError(
      `pid ${pid} is the peer.sh process or the round session leader`,
      409,
      "PROTECTED_PID",
    );
  }

  const child = running.children.find((item) => item.pid === pid);
  if (!child) {
    throw new OpsError(
      `pid ${pid} is not an active child of this round`,
      409,
      "NOT_ACTIVE_CHILD",
    );
  }
  if (isPeerScriptCommand(child.command)) {
    throw new OpsError("refusing to kill a peer.sh process", 409, "PROTECTED_PID");
  }

  const inspection = await store.inspectProcess(pid);
  if (!inspection || inspection.zombie) {
    throw new OpsError(`child process ${pid} is no longer alive`, 409, "PROCESS_GONE");
  }
  if (isPeerScriptCommand(inspection.command)) {
    throw new OpsError("refusing to kill a peer.sh process", 409, "PROTECTED_PID");
  }

  sendSignal(signaler(injectedSignaler(options)), pid, "SIGTERM");
  return {
    ok: true,
    pid,
    message: `sent SIGTERM to child pid ${pid}`,
  };
}

function validRoundToken(value) {
  return (
    typeof value === "string" &&
    ROUND_TOKEN_RE.test(value) &&
    value !== "." &&
    value !== ".."
  );
}

function parseRoundToken(roundText) {
  const match = roundText.match(/^token=([^\r\n]*)$/m);
  const token = match?.[1]?.trim() || null;
  if (token && !validRoundToken(token)) {
    throw new OpsError(
      "lock round token contains unsafe path characters",
      409,
      "INVALID_ROUND_TOKEN",
    );
  }
  return token;
}

function pathWithin(root, child) {
  const resolvedRoot = path.resolve(root);
  const resolvedChild = path.resolve(child);
  return (
    resolvedChild === resolvedRoot ||
    resolvedChild.startsWith(`${resolvedRoot}${path.sep}`)
  );
}

async function inspectForDeadlock(store, procInspector, pid) {
  const inspector =
    procInspector ||
    (typeof store.inspectProcess === "function" ? store : null);
  if (!inspector || typeof inspector.inspectProcess !== "function") {
    throw new OpsError(
      "process inspector is unavailable; refusing to clear lock",
      409,
      "PROCESS_INSPECTION_UNAVAILABLE",
    );
  }
  try {
    return await inspector.inspectProcess(pid);
  } catch (error) {
    throw new OpsError(
      `failed to re-check pid ${pid}: ${error.message}`,
      409,
      "PROCESS_INSPECTION_FAILED",
    );
  }
}

function assertDeadlockedTopic(detail, topic) {
  if (detail?.topic?.status !== "deadlock" || !detail.topic.deadlock) {
    throw new OpsError(
      `topic ${topic} is not currently deadlocked`,
      409,
      "NOT_DEADLOCK",
    );
  }
}

export async function clearDeadlock(options = {}) {
  const topic = options.topic;
  if (!validTopicName(topic)) {
    throw new OpsError("invalid topic", 400, "INVALID_TOPIC");
  }
  if (isEnsembleManagedTopicName(topic)) {
    throw new OpsError(`topic not found: ${topic}`, 404, "TOPIC_NOT_FOUND");
  }
  const store =
    options.store ||
    new PeerStore({
      peerHome: options.peerHome,
      procInspector: options.procInspector,
    });
  const peerHome = path.resolve(
    options.peerHome ||
      store.peerHome ||
      process.env.PEER_HOME ||
      path.join(os.homedir(), ".peer"),
  );
  const topicDir = path.join(peerHome, "topics", topic);
  const lockDir = path.join(topicDir, "lock");
  if (!pathWithin(peerHome, lockDir)) {
    throw new OpsError("unsafe lock path", 409, "UNSAFE_LOCK_PATH");
  }

  const detail = await store.getTopic(topic);
  assertDeadlockedTopic(detail, topic);

  let lockStat;
  try {
    lockStat = await fs.lstat(lockDir);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      throw new OpsError(
        `lock directory disappeared for topic ${topic}`,
        409,
        "LOCK_CHANGED",
      );
    }
    throw error;
  }
  if (!lockStat.isDirectory() || lockStat.isSymbolicLink()) {
    throw new OpsError(
      "refusing to remove a non-directory or symlinked lock path",
      409,
      "UNSAFE_LOCK_PATH",
    );
  }

  const roundText = await fs
    .readFile(path.join(lockDir, "round"), "utf8")
    .catch((error) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return "";
      throw error;
    });
  const token = parseRoundToken(roundText);

  const ownerText = await fs
    .readFile(path.join(lockDir, "owner"), "utf8")
    .catch((error) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return "";
      throw error;
    });
  const ownerStartMatch = ownerText.match(/^start=(.+)$/m);
  const expectedStart = ownerStartMatch
    ? ownerStartMatch[1].trim().replace(/\s+/g, " ")
    : "";

  const lockPid = detail.topic.deadlock.pid;
  if (lockPid) {
    const inspection = await inspectForDeadlock(
      store,
      options.procInspector,
      lockPid,
    );
    const actualStart = inspection?.lstart
      ? String(inspection.lstart).trim().replace(/\s+/g, " ")
      : "";
    const ownerMismatch = Boolean(
      expectedStart && actualStart && expectedStart !== actualStart,
    );
    if (
      inspection &&
      !inspection.unknown &&
      !inspection.zombie &&
      !ownerMismatch &&
      isPeerScriptCommand(inspection.command)
    ) {
      throw new OpsError(
        `pid ${lockPid} is still a live peer.sh process`,
        409,
        "ACTIVE_PEER_PROCESS",
      );
    }
  }

  const refreshed = await store.getTopic(topic);
  assertDeadlockedTopic(refreshed, topic);
  const refreshedLockStat = await fs.lstat(lockDir);
  if (
    refreshedLockStat.ino !== lockStat.ino ||
    refreshedLockStat.dev !== lockStat.dev
  ) {
    throw new OpsError(
      "lock directory changed while validating deadlock",
      409,
      "LOCK_CHANGED",
    );
  }

  // Prefer the Go engine's narrow single-topic reclaim when available so any
  // surviving orphan `sid` session processes are reaped BEFORE deleting lock/
  // and rounds/<token> (preventing untrackable permanent orphan agents).
  if (token && options.peerSh && validExecutable(options.peerSh)) {
    const gcRes = await runPeerGc(["gc", "--yes", "--topic", topic], {
      peerHome,
      peerSh: options.peerSh,
      env: options.env,
      timeoutMs: options.timeoutMs ?? 15_000,
    });
    const postStat = await fs.lstat(lockDir).catch(() => null);
    if (gcRes.ok && !postStat) {
      return {
        ok: true,
        topic,
        cleared: true,
        markerRemoved: true,
        reapedByEngine: true,
        message: `已回收 ${topic} 残留锁及孤儿会话进程`,
      };
    }
    if (!postStat) {
      throw new OpsError(
        "lock directory disappeared during engine reclaim",
        409,
        "LOCK_CHANGED",
      );
    }
    if (
      postStat.ino !== lockStat.ino ||
      postStat.dev !== lockStat.dev ||
      /拒绝清理|已被新进程/.test(String(gcRes.output || ""))
    ) {
      throw new OpsError(
        `lock for ${topic} became active or changed during reclaim`,
        409,
        "ACTIVE_PEER_PROCESS",
      );
    }
    store.invalidate?.(topic);
    const afterGc = await store.getTopic(topic);
    assertDeadlockedTopic(afterGc, topic);
  }

  const quarantineDir = path.join(
    topicDir,
    `.lock-clear-${crypto.randomUUID()}`,
  );
  try {
    await fs.rename(lockDir, quarantineDir);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      throw new OpsError(
        "lock directory disappeared before removal",
        409,
        "LOCK_CHANGED",
      );
    }
    throw error;
  }

  let markerRemoved = false;
  try {
    await fs.rm(quarantineDir, { recursive: true, force: true });
    if (token) {
      const roundsDir = path.join(peerHome, "rounds");
      const markerPath = path.resolve(roundsDir, token);
      if (
        path.dirname(markerPath) !== path.resolve(roundsDir) ||
        !pathWithin(roundsDir, markerPath)
      ) {
        throw new OpsError(
          "round marker path escapes rounds directory",
          409,
          "INVALID_ROUND_TOKEN",
        );
      }
      await fs.rm(markerPath, { force: true });
      markerRemoved = true;
    }
  } catch (error) {
    if (error instanceof OpsError) throw error;
    throw new OpsError(
      `failed to finish deadlock cleanup: ${error.message}`,
      500,
      "CLEANUP_FAILED",
    );
  }

  return {
    ok: true,
    topic,
    cleared: true,
    markerRemoved,
    message: markerRemoved
      ? `cleared deadlock for ${topic}; removed lock and round marker`
      : `cleared deadlock for ${topic}; removed lock`,
  };
}

export async function clearDeadlocks(options = {}) {
  const store =
    options.store ||
    new PeerStore({
      peerHome: options.peerHome,
      procInspector: options.procInspector,
    });
  let topics;
  if (Array.isArray(options.topics)) {
    if (!options.topics.length) {
      throw new OpsError("topics must not be empty", 400, "INVALID_TOPICS");
    }
    for (const topic of options.topics) {
      if (!validTopicName(topic)) {
        throw new OpsError("invalid topic", 400, "INVALID_TOPIC");
      }
    }
    topics = [...new Set(options.topics)];
  } else if (options.all === true) {
    const overview = await store.getOverview();
    topics = overview.topics
      .filter(
        (topic) =>
          topic.status === "deadlock" &&
          !isEnsembleManagedTopicName(topic.name),
      )
      .map((topic) => topic.name);
  } else {
    throw new OpsError(
      "topics array or all=true is required",
      400,
      "INVALID_TOPICS",
    );
  }

  const cleared = [];
  const skipped = [];
  for (const topic of topics) {
    try {
      await clearDeadlock({
        ...options,
        topic,
        store,
      });
      cleared.push(topic);
    } catch (error) {
      if (
        !(error instanceof OpsError) &&
        !(
          Number.isInteger(error?.statusCode) &&
          error.statusCode >= 400 &&
          error.statusCode < 500
        )
      ) {
        throw error;
      }
      skipped.push({
        topic,
        code: error.code,
        message: error.message,
      });
    }
  }

  return {
    ok: true,
    cleared,
    skipped,
    message: `cleared ${cleared.length} deadlock${cleared.length === 1 ? "" : "s"}${
      skipped.length ? `; skipped ${skipped.length}` : ""
    }`,
  };
}

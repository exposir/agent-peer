import { execFileSync, spawn } from "node:child_process";
import { statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  PeerStore,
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

function validExecutable(filePath) {
  try {
    return Boolean(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function commandOnPath() {
  try {
    const output = execFileSync(
      process.platform === "win32" ? "where" : "which",
      ["peer.sh"],
      {
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    return output.split(/\r?\n/).find(Boolean) || null;
  } catch {
    return null;
  }
}

export function detectPeerSh(options = {}) {
  const env = options.env || process.env;
  if (env.PEER_SH) return path.resolve(env.PEER_SH);

  const home = options.homeDir || os.homedir();
  const candidates = [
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

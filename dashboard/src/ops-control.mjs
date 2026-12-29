// [INPUT]: 依赖 node:child_process、node:fs、node:os、node:path 与 ./ops.mjs 的 OpsError/detectPeerSh 及 ./peer-store.mjs
// [OUTPUT]: 导出 askTopic（按话题 scope 受并发约束地异步派发续聊并回推异步失败）、mergeTopic（单支/全量未合入归档与着陆）及 dropTopic（安全丢弃分支），只读门面统一拒绝 Ensemble 托管话题
// [POS]: dashboard/src 的交互控制面执行层，打通看板从只读观测到直接调度续聊、合入与回收分支的产品闭环
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { OpsError, detectPeerSh } from "./ops.mjs";
import {
  PeerStore,
  isEnsembleManagedTopicName,
  validTopicName,
} from "./peer-store.mjs";

const MAX_MESSAGE_CHARS = 32 * 1024;
const SAFE_MODEL_RE = /^[A-Za-z0-9._:/#[\]@-]+$/;
const SAFE_SCOPE_RE = /^[A-Za-z0-9._-]+$/;
const ASYNC_STDERR_LIMIT = 16 * 1024;

function validScopeName(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value !== "." &&
    value !== ".." &&
    SAFE_SCOPE_RE.test(value)
  );
}

async function resolveTopicScope(store, topic) {
  let scopes = null;
  try {
    if (typeof store.getOverview === "function") {
      scopes = (await store.getOverview())?.scopes;
    } else if (typeof store.getScopes === "function") {
      scopes = await store.getScopes();
    }
  } catch {
    scopes = null;
  }
  if (!Array.isArray(scopes)) return null;
  for (const entry of scopes) {
    if (!validScopeName(entry?.scope)) continue;
    if (Array.isArray(entry.topics) && entry.topics.includes(topic)) {
      return entry.scope;
    }
    if (entry.current && Object.values(entry.current).includes(topic)) {
      return entry.scope;
    }
  }
  return null;
}

function validExecutable(filePath) {
  try {
    return Boolean(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function appendLimited(current, chunk, limit = 256 * 1024) {
  const next = current + String(chunk);
  return next.length <= limit ? next : next.slice(-limit);
}

function resolveRuntime(options = {}) {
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
  const peerSh = options.peerSh || detectPeerSh({ env: options.env });
  if (!peerSh || !validExecutable(peerSh)) {
    throw new OpsError(
      `peer executable not found${peerSh ? ` at ${peerSh}` : ""}`,
      500,
      "PEER_BIN_NOT_FOUND",
    );
  }
  return { store, peerHome, peerSh };
}

function runPeerSyncCommand(peerSh, args, { peerHome, env, timeoutMs = 30_000 }) {
  return new Promise((resolve) => {
    let output = "";
    let settled = false;
    let timedOut = false;
    const child = spawn(peerSh, args, {
      env: { ...process.env, ...(env || {}), PEER_HOME: peerHome },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => {
        if (!settled) child.kill("SIGKILL");
      }, 1000).unref();
    }, timeoutMs);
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
      resolve({ ok: false, exitCode: null, output: error.message });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const trimmed = output.trim();
      resolve({
        ok: !timedOut && code === 0,
        exitCode: code,
        output: timedOut ? `${trimmed}\ncommand timed out`.trim() : trimmed,
      });
    });
  });
}

export async function askTopic(options = {}) {
  const topic = String(options.topic ?? "").trim();
  if (!validTopicName(topic)) {
    throw new OpsError("invalid topic name", 400, "INVALID_TOPIC");
  }
  if (isEnsembleManagedTopicName(topic)) {
    throw new OpsError(`topic not found: ${topic}`, 404, "TOPIC_NOT_FOUND");
  }
  const message = typeof options.message === "string" ? options.message : "";
  if (!message.trim()) {
    throw new OpsError("message must not be empty", 400, "EMPTY_MESSAGE");
  }
  if (message.length > MAX_MESSAGE_CHARS) {
    throw new OpsError("message exceeds 32KB limit", 400, "MESSAGE_TOO_LARGE");
  }
  const model =
    options.model !== undefined && options.model !== null && String(options.model).trim()
      ? String(options.model).trim()
      : null;
  if (model && !SAFE_MODEL_RE.test(model)) {
    throw new OpsError("invalid model identifier", 400, "INVALID_MODEL");
  }

  const { store, peerHome, peerSh } = resolveRuntime(options);
  const detail = await store.getTopic(topic);
  const summary = detail.topic;
  if (summary.session === "anchor") {
    throw new OpsError(
      "锚点主话题仅承载子分支拓扑，请选择具体分支或真实会话话题发送消息",
      409,
      "ANCHOR_TOPIC",
    );
  }
  const wait = options.wait === true;
  if ((summary.status === "running" || summary.status === "stalled") && !wait) {
    throw new OpsError(
      "该话题当前正在运行，请开启排队发送 (--wait) 或先停止当前轮次",
      409,
      "TOPIC_BUSY",
    );
  }

  const scope = await resolveTopicScope(store, topic);
  const args = ["ask", topic];
  if (scope) args.push("--scope", scope);
  if (wait) args.push("--wait");
  if (model) args.push("--model", model);

  const startupWaitMs = Number.isInteger(options.startupWaitMs)
    ? options.startupWaitMs
    : 120;

  return new Promise((resolve, reject) => {
    let stderrText = "";
    let settled = false;
    let asyncAccepted = false;

    const reportAsyncFailure = (code, message) => {
      store.invalidate(topic);
      if (typeof options.onAsyncError !== "function") return;
      try {
        options.onAsyncError({
          topic,
          code: code ?? null,
          message:
            message || `peer ask exited with code ${code ?? "unknown"}`,
        });
      } catch {
        // Listener failures never affect the detached child lifecycle
      }
    };

    const child = spawn(peerSh, args, {
      detached: true,
      env: { ...process.env, ...(options.env || {}), PEER_HOME: peerHome },
      stdio: ["pipe", "ignore", "pipe"],
    });

    child.stderr.on("data", (chunk) => {
      stderrText = appendLimited(stderrText, chunk, ASYNC_STDERR_LIMIT);
    });

    child.on("error", (error) => {
      if (!settled) {
        settled = true;
        reject(new OpsError(error.message, 500, "SPAWN_FAILED"));
        return;
      }
      if (asyncAccepted) reportAsyncFailure(null, error.message);
    });

    child.on("close", (code) => {
      store.invalidate(topic);
      if (!settled) {
        settled = true;
        if (code === 0) {
          resolve({
            ok: true,
            topic,
            pid: child.pid ?? null,
            queued: wait,
            completedImmediately: true,
            message: `话题 ${topic} 已执行完成`,
          });
          return;
        }
        reject(
          new OpsError(
            stderrText.trim() || `peer ask exited with code ${code}`,
            code === 3 ? 409 : 400,
            code === 3 ? "TOPIC_BUSY" : "ASK_FAILED",
          ),
        );
        return;
      }
      if (asyncAccepted && code !== 0) {
        reportAsyncFailure(
          code,
          stderrText.trim() || `peer ask exited with code ${code}`,
        );
      }
    });

    child.stdin.on("error", () => {});
    child.stdin.end(message.endsWith("\n") ? message : `${message}\n`);

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      asyncAccepted = true;
      child.unref();
      child.stderr?.unref?.();
      store.invalidate(topic);
      resolve({
        ok: true,
        topic,
        pid: child.pid ?? null,
        queued: wait,
        completedImmediately: false,
        message: wait
          ? `已加入话题 ${topic} 队列等待执行`
          : `已向话题 ${topic} 派发新轮次`,
      });
    }, startupWaitMs);
    timer.unref?.();
  });
}

export async function mergeTopic(options = {}) {
  const topic = String(options.topic ?? "").trim();
  if (!validTopicName(topic)) {
    throw new OpsError("invalid topic name", 400, "INVALID_TOPIC");
  }
  if (isEnsembleManagedTopicName(topic)) {
    throw new OpsError(`topic not found: ${topic}`, 404, "TOPIC_NOT_FOUND");
  }
  const { store, peerHome, peerSh } = resolveRuntime(options);
  const detail = await store.getTopic(topic);
  const unmerged = options.unmerged === true;

  if (!unmerged && !detail.topic.parent) {
    throw new OpsError(
      "该话题是主话题，合并其未合入子分支请传 unmerged: true",
      400,
      "NOT_A_BRANCH",
    );
  }

  const args = unmerged
    ? ["merge", "--unmerged", "--from", topic, "--no-ask"]
    : ["merge", topic, "--no-ask"];
  if (options.land === true) args.push("--land");
  if (options.cleanup === true) args.push("--cleanup");

  const result = await runPeerSyncCommand(peerSh, args, {
    peerHome,
    env: options.env,
    timeoutMs: options.timeoutMs ?? 30_000,
  });
  store.invalidate();

  if (!result.ok) {
    throw new OpsError(
      result.output || `merge failed (exit ${result.exitCode})`,
      409,
      "MERGE_FAILED",
    );
  }
  return {
    ok: true,
    topic,
    unmerged,
    exitCode: result.exitCode,
    output: result.output,
    message: result.output || `已合入 ${topic}`,
  };
}

export async function dropTopic(options = {}) {
  const topic = String(options.topic ?? "").trim();
  if (!validTopicName(topic)) {
    throw new OpsError("invalid topic name", 400, "INVALID_TOPIC");
  }
  if (isEnsembleManagedTopicName(topic)) {
    throw new OpsError(`topic not found: ${topic}`, 404, "TOPIC_NOT_FOUND");
  }
  const { store, peerHome, peerSh } = resolveRuntime(options);
  const detail = await store.getTopic(topic);
  if (!detail.topic.parent) {
    throw new OpsError("只能丢弃子分支话题，不能丢弃主话题", 400, "NOT_A_BRANCH");
  }

  const args = ["drop", topic];
  if (options.force === true) args.push("--force");

  const result = await runPeerSyncCommand(peerSh, args, {
    peerHome,
    env: options.env,
    timeoutMs: options.timeoutMs ?? 20_000,
  });
  store.invalidate();

  if (!result.ok) {
    throw new OpsError(
      result.output || `drop failed (exit ${result.exitCode})`,
      409,
      "DROP_FAILED",
    );
  }
  return {
    ok: true,
    topic,
    exitCode: result.exitCode,
    output: result.output,
    message: result.output || `已丢弃分支 ${topic}`,
  };
}

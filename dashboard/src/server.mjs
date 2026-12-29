// [INPUT]: 依赖 node:http、./peer-store.mjs、./topic-summarizer.mjs、./ops.mjs、./ops-control.mjs 与 ./sse-static.mjs 传输层
// [OUTPUT]: 导出 createServer 本地回环绑定 HTTP 服务工厂，校验 Host/Origin 与全量 POST CSRF，路由 /api/* 查询、交互控制面动作、运维 POST 后探针失效与强制对账、ops-error 广播（拒绝 Ensemble 托管话题摘要入队）与前端静态资产
// [POS]: dashboard/src 的 HTTP API 网关与生命周期入口，被 CLI（bin/peer-dashboard.mjs）与 Electron 主进程嵌入调用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  askTopic,
  dropTopic,
  mergeTopic,
} from "./ops-control.mjs";
import {
  clearDeadlock,
  clearDeadlocks,
  detectPeerSh,
  killChild,
  runGcExecute,
  runGcPreview,
  stopRound,
} from "./ops.mjs";
import {
  DEFAULT_PEER_HOME,
  PeerStore,
  PeerStoreError,
  isEnsembleManagedTopicName,
  validRawFileName,
  validTopicName,
} from "./peer-store.mjs";
import {
  sendJson,
  sendJsonBuffer,
  sendText,
  serveOverviewStream,
  serveStatic,
  serveTopicStream,
} from "./sse-static.mjs";
import { TopicSummarizer } from "./topic-summarizer.mjs";

const DEFAULT_PUBLIC_DIR = fileURLToPath(new URL("../public/", import.meta.url));
const MAX_BODY_BYTES = 64 * 1024;
const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;

function isAllowedHostHeader(value) {
  return typeof value === "string" && LOOPBACK_HOST_RE.test(value.trim());
}

function isAllowedOriginHeader(value) {
  if (value === undefined || value === null || value === "") return true;
  const origin = String(value).trim();
  if (origin === "null" || origin.startsWith("file://")) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const hostname = parsed.hostname.toLowerCase();
    return (
      hostname === "127.0.0.1" ||
      hostname === "localhost" ||
      hostname === "[::1]" ||
      hostname === "::1"
    );
  } catch {
    return false;
  }
}

function apiError(res, error) {
  const statusCode =
    Number.isInteger(error.statusCode) && error.statusCode >= 400
      ? error.statusCode
      : 500;
  const payload = {
    error: statusCode >= 500 ? "internal server error" : error.message,
    code: error.code || (statusCode >= 500 ? "INTERNAL_ERROR" : "REQUEST_ERROR"),
  };
  if (statusCode >= 500) {
    console.error(error);
  }
  sendJson(res, statusCode, payload);
}

function assertGet(req) {
  if (req.method !== "GET") {
    throw new PeerStoreError("method not allowed", 405, "METHOD_NOT_ALLOWED");
  }
}

function assertPost(req) {
  if (req.method !== "POST") {
    throw new PeerStoreError("method not allowed", 405, "METHOD_NOT_ALLOWED");
  }
}

function decodeSegments(pathname) {
  const segments = pathname.split("/").filter(Boolean).map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      throw new PeerStoreError("invalid URL encoding", 400, "INVALID_URL");
    }
  });
  return segments;
}

async function readJsonBody(req) {
  const contentLength = Number(req.headers["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    throw new PeerStoreError("request body too large", 413, "BODY_TOO_LARGE");
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw new PeerStoreError("request body too large", 413, "BODY_TOO_LARGE");
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new Error("body must be a JSON object");
    }
    return body;
  } catch {
    throw new PeerStoreError("invalid JSON body", 400, "INVALID_JSON");
  }
}

function parseLimit(value) {
  if (value === null) return 400;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 0 || limit > 5000) {
    throw new PeerStoreError(
      "limit must be an integer between 0 and 5000",
      400,
      "INVALID_LIMIT",
    );
  }
  return limit;
}


async function handleOps(req, res, segments, context, requestUrl) {
  if (segments.length < 3) {
    throw new PeerStoreError("not found", 404, "NOT_FOUND");
  }
  const action = segments[2];

  if (action === "gc") {
    if (req.method === "GET") {
      const result = await runGcPreview(context.opsOptions);
      sendJson(res, 200, result);
      return;
    }
    if (req.method === "POST") {
      const body = await readJsonBody(req);
      if (body.confirm !== true) {
        throw new PeerStoreError(
          "gc execution requires confirm: true",
          400,
          "CONFIRMATION_REQUIRED",
        );
      }
      const result = await runGcExecute(context.opsOptions);
      sendJson(res, 200, result);
      return;
    }
    sendJson(res, 405, { error: "method not allowed" }, { Allow: "GET, POST" });
    return;
  }

  if (action === "stop-round" || action === "kill-child") {
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method not allowed" }, { Allow: "POST" });
      return;
    }
    const body = await readJsonBody(req);
    const result =
      action === "stop-round"
        ? await stopRound({
            topic: body.topic,
            store: context.store,
            signalProcess: context.signalProcess,
          })
        : await killChild({
            topic: body.topic,
            pid: body.pid,
            store: context.store,
            signalProcess: context.signalProcess,
          });
    sendJson(res, 200, result);
    return;
  }

  if (action === "clear-deadlock") {
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method not allowed" }, { Allow: "POST" });
      return;
    }
    if (req.headers["x-peer-dashboard-op"] !== "1") {
      sendJson(
        res,
        403,
        {
          error: "missing or invalid X-Peer-Dashboard-Op",
          code: "OPS_HEADER_REJECTED",
        },
      );
      return;
    }
    const body = await readJsonBody(req);
    let result;
    if (typeof body.topic === "string") {
      result = await clearDeadlock({
        topic: body.topic,
        store: context.store,
        peerHome: context.opsOptions.peerHome,
        peerSh: context.opsOptions.peerSh,
        env: context.opsOptions.env,
        procInspector: context.procInspector,
      });
    } else if (Array.isArray(body.topics) || body.all === true) {
      result = await clearDeadlocks({
        topics: body.topics,
        all: body.all === true,
        store: context.store,
        peerHome: context.opsOptions.peerHome,
        peerSh: context.opsOptions.peerSh,
        env: context.opsOptions.env,
        procInspector: context.procInspector,
      });
    } else {
      throw new PeerStoreError(
        "topic or topics is required",
        400,
        "INVALID_REQUEST",
      );
    }
    sendJson(res, 200, result);
    return;
  }

  if (action === "ask" || action === "merge" || action === "drop") {
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method not allowed" }, { Allow: "POST" });
      return;
    }
    if (req.headers["x-peer-dashboard-op"] !== "1") {
      sendJson(res, 403, {
        error: "missing or invalid X-Peer-Dashboard-Op",
        code: "OPS_HEADER_REJECTED",
      });
      return;
    }
    const body = await readJsonBody(req);
    const baseOpts = {
      topic: body.topic,
      store: context.store,
      peerHome: context.opsOptions.peerHome,
      peerSh: context.opsOptions.peerSh,
      env: context.opsOptions.env,
      procInspector: context.procInspector,
    };
    const result =
      action === "ask"
        ? await askTopic({
            ...baseOpts,
            message: body.message,
            model: body.model,
            wait: body.wait === true,
            onAsyncError: (event) => context.broadcastOpsError?.(event),
          })
        : action === "merge"
          ? await mergeTopic({
              ...baseOpts,
              unmerged: body.unmerged === true,
              land: body.land === true,
              cleanup: body.cleanup === true,
            })
          : await dropTopic({
              ...baseOpts,
              force: body.force === true,
            });
    sendJson(res, 200, result);
    return;
  }

  throw new PeerStoreError(
    `unknown ops endpoint: ${requestUrl.pathname}`,
    404,
    "NOT_FOUND",
  );
}

async function handleApi(req, res, requestUrl, context) {
  const segments = decodeSegments(requestUrl.pathname);
  if (segments[0] !== "api") {
    throw new PeerStoreError("not found", 404, "NOT_FOUND");
  }

  const isPostEndpoint =
    segments[1] === "ops" ||
    (segments[1] === "summaries" &&
      segments[2] === "ensure" &&
      segments.length === 3);
  if (
    req.method === "POST" &&
    isPostEndpoint &&
    req.headers["x-requested-with"] !== "peer-dashboard"
  ) {
    sendJson(res, 403, {
      error: "missing or invalid X-Requested-With",
      code: "CSRF_REJECTED",
    });
    return;
  }

  if (segments[1] === "overview" && segments.length === 2) {
    assertGet(req);
    const forceParam = requestUrl.searchParams.get("force");
    const force = forceParam === "1" || forceParam === "true";
    const snapshot = await context.store.getOverviewSnapshot({ force });
    sendJsonBuffer(res, 200, snapshot.jsonBuffer);
    return;
  }

  if (
    (segments[1] === "stream" || segments[1] === "events") &&
    segments.length === 2
  ) {
    assertGet(req);
    await serveOverviewStream(req, res, context.store, context, requestUrl);
    return;
  }

  if (segments[1] === "summaries" && segments[2] === "ensure" && segments.length === 3) {
    assertPost(req);
    const body = await readJsonBody(req);
    const rawTopics = Array.isArray(body?.topics) ? body.topics : [];
    const valid = rawTopics.filter((name) => {
      const value = String(name || "");
      return validTopicName(value) && !isEnsembleManagedTopicName(value);
    });
    const force = Boolean(body?.force);
    const queued = context.summarizer
      ? context.summarizer.enqueue(valid.slice(0, 30), { force })
      : [];
    sendJson(res, 200, {
      ok: true,
      enabled: Boolean(context.summarizer?.enabled),
      queued,
    });
    return;
  }

  if (segments[1] === "ops") {
    await handleOps(req, res, segments, context, requestUrl);
    if (req.method === "POST") {
      context.store.worktreeProber?.invalidate?.();
      if (typeof context.store.forceReconcile === "function") {
        context.store.forceReconcile();
      } else if (typeof context.store.invalidate === "function") {
        context.store.invalidate();
      }
    }
    return;
  }

  if (segments[1] === "topics" && segments.length >= 3) {
    const topic = segments[2];
    if (!validTopicName(topic)) {
      throw new PeerStoreError("invalid topic name", 400, "INVALID_TOPIC");
    }

    if (segments.length === 3) {
      assertGet(req);
      sendJson(res, 200, await context.store.getTopic(topic));
      return;
    }

    if (segments[3] === "orchestration" && segments.length === 4) {
      assertGet(req);
      if (typeof context.store.getOrchestrationSnapshot === "function") {
        const snapshot = await context.store.getOrchestrationSnapshot(topic);
        sendJsonBuffer(res, 200, snapshot.jsonBuffer);
      } else {
        sendJson(res, 200, await context.store.getOrchestration(topic));
      }
      return;
    }

    if (segments[3] === "stream" && segments.length === 4) {
      assertGet(req);
      await serveTopicStream(
        req,
        res,
        context.store,
        topic,
        requestUrl.searchParams.get("file"),
        context,
      );
      return;
    }

    if (segments[3] === "raw" && segments.length === 5) {
      assertGet(req);
      const file = segments[4];
      if (!validRawFileName(file)) {
        throw new PeerStoreError("invalid raw file name", 400, "INVALID_FILE");
      }
      const mode = requestUrl.searchParams.get("mode") || "parsed";
      if (mode !== "parsed" && mode !== "raw") {
        throw new PeerStoreError(
          "mode must be parsed or raw",
          400,
          "INVALID_MODE",
        );
      }
      const limit = parseLimit(requestUrl.searchParams.get("limit"));
      sendJson(
        res,
        200,
        await context.store.getRaw(topic, file, { mode, limit }),
      );
      return;
    }
  }

  throw new PeerStoreError("not found", 404, "NOT_FOUND");
}

export function createServer(options = {}) {
  const ownsStore = !options.store;
  const overviewIntervalMs = options.overviewIntervalMs ?? 2000;
  const reconcileIntervalMs =
    options.reconcileIntervalMs ??
    (overviewIntervalMs < 1000 ? Math.max(overviewIntervalMs * 2, 120) : 5_000);
  const store =
    options.store ||
    new PeerStore({
      peerHome: options.peerHome,
      procInspector: options.procInspector,
      now: options.now,
      maxParallel: options.maxParallel,
      reconcileIntervalMs,
      watch: options.watch !== false,
    });
  const publicDir = path.resolve(options.publicDir || DEFAULT_PUBLIC_DIR);
  const peerHome = path.resolve(
    options.peerHome || store.peerHome,
  );
  const peerSh =
    options.peerSh === undefined ? detectPeerSh() : options.peerSh;
  const enableAiSummary =
    options.enableAiSummary !== undefined
      ? Boolean(options.enableAiSummary)
      : peerHome === path.resolve(DEFAULT_PEER_HOME);
  const summarizer =
    options.summarizer ||
    new TopicSummarizer({
      peerHome,
      store,
      env: options.env,
      enabled: enableAiSummary,
      onSummarized: (topicName) => {
        if (typeof store.invalidate === "function") {
          store.invalidate(topicName);
        }
      },
    });
  const opsErrorListeners = new Set();
  const context = {
    store,
    summarizer,
    procInspector: options.procInspector,
    publicDir,
    signalProcess:
      options.signalProcess ||
      options.killProcess ||
      (typeof options.kill === "function" ? options.kill : undefined),
    overviewIntervalMs: options.overviewIntervalMs ?? 2000,
    streamIntervalMs: options.streamIntervalMs ?? 1000,
    heartbeatMs: options.heartbeatMs ?? 15_000,
    opsOptions: {
      peerHome,
      peerSh,
      env: options.env,
      timeoutMs: options.gcTimeoutMs,
    },
    subscribeOpsError(listener) {
      if (typeof listener !== "function") return () => {};
      opsErrorListeners.add(listener);
      return () => {
        opsErrorListeners.delete(listener);
      };
    },
    broadcastOpsError(payload) {
      for (const listener of [...opsErrorListeners]) {
        try {
          listener(payload);
        } catch {
          // Ignore individual stream write failures
        }
      }
    },
  };

  const server = http.createServer((req, res) => {
    const rawPath = String(req.url || "/").split("?")[0];
    const rawIsApi = rawPath === "/api" || rawPath.startsWith("/api/");
    if (rawIsApi) {
      if (!isAllowedHostHeader(req.headers.host)) {
        sendJson(res, 403, {
          error: "forbidden host header",
          code: "ORIGIN_REJECTED",
        });
        return;
      }
      if (!isAllowedOriginHeader(req.headers.origin)) {
        sendJson(res, 403, {
          error: "forbidden origin header",
          code: "ORIGIN_REJECTED",
        });
        return;
      }
    }
    let requestUrl;
    try {
      requestUrl = new URL(
        req.url || "/",
        `http://${req.headers.host || "127.0.0.1"}`,
      );
    } catch {
      sendText(res, 400, "bad request\n");
      return;
    }

    const isApi = requestUrl.pathname === "/api" || requestUrl.pathname.startsWith("/api/");
    if (isApi && !rawIsApi) {
      if (
        !isAllowedHostHeader(req.headers.host) ||
        !isAllowedOriginHeader(req.headers.origin)
      ) {
        sendJson(res, 403, {
          error: "forbidden origin",
          code: "ORIGIN_REJECTED",
        });
        return;
      }
    }
    const operation = isApi
      ? handleApi(req, res, requestUrl, context)
      : serveStatic(req, res, publicDir, requestUrl.pathname);
    Promise.resolve(operation).catch((error) => {
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      apiError(res, error);
    });
  });

  server.on("clientError", (error, socket) => {
    if (error.code === "ECONNRESET" || !socket.writable) return;
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });

  if (enableAiSummary && summarizer.enabled) {
    const warmTimer = setTimeout(() => {
      void store
        .getOverview()
        .then((overview) => {
          const candidates = (overview.topics || [])
            .filter((topic) => topic.summaryStale)
            .slice(0, 12)
            .map((topic) => topic.name);
          if (candidates.length > 0) summarizer.enqueue(candidates);
        })
        .catch(() => {});
    }, 600);
    warmTimer.unref?.();
    server.on("close", () => clearTimeout(warmTimer));
  }

  server.on("close", () => {
    summarizer?.close?.();
    if (ownsStore && typeof store.close === "function") {
      store.close();
    }
  });

  return server;
}

export { DEFAULT_PUBLIC_DIR };

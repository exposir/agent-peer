import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_PEER_HOME,
  PeerStore,
  PeerStoreError,
  validRawFileName,
  validTopicName,
} from "./peer-store.mjs";
import { TopicSummarizer } from "./topic-summarizer.mjs";
import {
  clearDeadlock,
  clearDeadlocks,
  detectPeerSh,
  killChild,
  runGcExecute,
  runGcPreview,
  stopRound,
} from "./ops.mjs";

const DEFAULT_PUBLIC_DIR = fileURLToPath(new URL("../public/", import.meta.url));
const MAX_BODY_BYTES = 64 * 1024;
const TOPIC_STREAM_LIMIT = 400;

const MIME_TYPES = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".ico", "image/x-icon"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".map", "application/json; charset=utf-8"],
  [".txt", "text/plain; charset=utf-8"],
]);

function applySecurityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
}

function sendJsonBuffer(res, statusCode, body, extraHeaders = {}) {
  if (res.writableEnded) return;
  applySecurityHeaders(res);
  for (const [name, headerValue] of Object.entries(extraHeaders)) {
    res.setHeader(name, headerValue);
  }
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", body.length);
  res.end(body);
}

function sendJson(res, statusCode, value, extraHeaders = {}) {
  if (res.writableEnded) return;
  sendJsonBuffer(res, statusCode, Buffer.from(JSON.stringify(value)), extraHeaders);
}

function sendText(res, statusCode, value, contentType = "text/plain; charset=utf-8") {
  if (res.writableEnded) return;
  const body = Buffer.from(String(value));
  applySecurityHeaders(res);
  res.statusCode = statusCode;
  res.setHeader("Content-Type", contentType);
  res.setHeader("Content-Length", body.length);
  res.end(body);
}

function friendlyMissingPage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>peer-dashboard frontend not built</title>
  <style>
    body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0d10;color:#e7e9ee;font:15px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace}
    main{max-width:44rem;padding:2rem;border:1px solid #2b3038;background:#11151a}
    h1{font-size:1.15rem;margin:0 0 .6rem;color:#fff} code{color:#9ccfd8}
  </style>
</head>
<body><main><h1>peer-dashboard frontend is not built</h1>
<p><code>public/index.html</code> is missing. The backend APIs are available at
<code>/api/overview</code>.</p></main></body></html>`;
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

function beginSse(req, res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    "X-Content-Type-Options": "nosniff",
  });
  res.write("retry: 2000\n\n");
  res.flushHeaders?.();

  let closed = false;
  const markClosed = () => {
    closed = true;
  };
  req.on("close", markClosed);
  res.on("close", markClosed);
  res.on("error", markClosed);

  return {
    isClosed: () => closed || res.writableEnded,
    send(eventName, data, id = null) {
      if (closed || res.writableEnded) return false;
      let frame = "";
      if (id !== null) frame += `id: ${id}\n`;
      frame += `event: ${eventName}\n`;
      frame += `data: ${JSON.stringify(data)}\n\n`;
      return res.write(frame);
    },
    sendFrame(frameBuffer) {
      if (closed || res.writableEnded) return false;
      return res.write(frameBuffer);
    },
    ping() {
      if (closed || res.writableEnded) return false;
      return res.write(": ping\n\n");
    },
    end() {
      if (closed || res.writableEnded) return;
      closed = true;
      res.end();
    },
  };
}

function safeTimer(callback, milliseconds, sse) {
  const timer = setInterval(() => {
    if (sse.isClosed()) {
      clearInterval(timer);
      return;
    }
    callback();
  }, milliseconds);
  timer.unref?.();
  return timer;
}

async function serveOverviewStream(req, res, store, options, requestUrl) {
  const sse = beginSse(req, res);
  const patchMode = requestUrl?.searchParams?.get("mode") === "patch";
  let busy = false;
  let pending = false;
  let lastRevision = -1;

  const emit = async (force = false) => {
    if (sse.isClosed()) return;
    if (busy) {
      pending = true;
      return;
    }
    busy = true;
    try {
      const snapshot = await store.getOverviewSnapshot();
      if (force || snapshot.revision !== lastRevision) {
        const prevRev = lastRevision;
        lastRevision = snapshot.revision;
        if (
          !force &&
          patchMode &&
          prevRev > 0 &&
          typeof store.getPatchFramesSince === "function"
        ) {
          const patchFrames = store.getPatchFramesSince(prevRev, snapshot.revision);
          if (patchFrames && patchFrames.length > 0) {
            for (const frame of patchFrames) {
              sse.sendFrame(frame);
            }
            return;
          }
        }
        sse.sendFrame(snapshot.sseFrame);
      }
    } catch (error) {
      sse.send("error", { error: error.message, code: error.code || "OVERVIEW_ERROR" });
    } finally {
      busy = false;
      if (pending && !sse.isClosed()) {
        pending = false;
        void emit(false);
      }
    }
  };

  await emit(true);
  const unsubscribe =
    typeof store.onChange === "function"
      ? store.onChange(() => void emit(false))
      : () => {};
  const overviewTimer = safeTimer(() => void emit(false), options.overviewIntervalMs, sse);
  const pingTimer = safeTimer(() => sse.ping(), options.heartbeatMs, sse);
  res.on("close", () => {
    unsubscribe();
    clearInterval(overviewTimer);
    clearInterval(pingTimer);
  });
}

async function serveTopicStream(req, res, store, topic, requestedFile, options) {
  const file = requestedFile || (await store.latestLogFile(topic));
  if (!file) {
    throw new PeerStoreError("topic has no raw log files", 404, "NO_LOGS");
  }
  if (!validRawFileName(file)) {
    throw new PeerStoreError("invalid raw file name", 400, "INVALID_FILE");
  }

  let view = await store.openRawView(topic, file, {
    mode: "parsed",
    limit: TOPIC_STREAM_LIMIT,
  });
  const sse = beginSse(req, res);
  let cursor = view.payload.offset;
  let readOffset = view.readOffset;
  let lastIno = view.stat.ino || null;
  let busy = false;
  let terminalError = false;

  const sendSnapshot = (nextView) => {
    cursor = nextView.payload.offset;
    readOffset = nextView.readOffset;
    lastIno = nextView.stat.ino || null;
    sse.send("snapshot", nextView.payload, `${file}:${nextView.payload.offset}`);
    nextView.buffer = null;
    nextView.payload = null;
  };

  sendSnapshot(view);

  const poll = async () => {
    if (busy || sse.isClosed()) return;
    busy = true;
    try {
      const stat = await store.getRawStat(topic, file);
      if (!stat) return;

      const rotated =
        Boolean(lastIno && stat.ino && stat.ino !== lastIno) ||
        stat.size < readOffset;
      if (rotated) {
        sse.send("reset", {
          file,
          reason: stat.ino && lastIno && stat.ino !== lastIno ? "rotated" : "truncated",
          offset: 0,
          bytes: stat.size,
        });
        view = await store.openRawView(topic, file, {
          mode: "parsed",
          limit: TOPIC_STREAM_LIMIT,
        });
        sendSnapshot(view);
        return;
      }

      if (stat.size <= readOffset) {
        lastIno = stat.ino || lastIno;
        return;
      }

      const chunk = await store.readRawRange(
        topic,
        file,
        readOffset,
        stat.size,
      );
      if (!chunk.length) return;
      readOffset += chunk.length;
      const appended = view.parser.push(chunk);
      if (!appended.rawChunk && appended.nextOffset <= cursor) return;

      const fromOffset = cursor;
      cursor = appended.nextOffset;
      sse.send(
        "append",
        {
          file,
          fromOffset,
          nextOffset: appended.nextOffset,
          bytes: stat.size,
          events: appended.events,
          rawChunk: appended.rawChunk,
          reset: false,
        },
        `${file}:${appended.nextOffset}`,
      );
      lastIno = stat.ino || lastIno;
    } catch (error) {
      if (sse.isClosed()) return;
      if (!terminalError) {
        terminalError = true;
        sse.send("error", {
          error: error.message,
          code: error.code || "STREAM_ERROR",
        });
      }
    } finally {
      busy = false;
    }
  };

  const pollTimer = safeTimer(poll, options.streamIntervalMs, sse);
  const pingTimer = safeTimer(() => sse.ping(), options.heartbeatMs, sse);
  res.on("close", () => {
    clearInterval(pollTimer);
    clearInterval(pingTimer);
  });
}

async function serveStatic(req, res, publicDir, pathname) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendText(res, 405, "method not allowed\n");
    return;
  }

  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    sendText(res, 400, "invalid URL encoding\n");
    return;
  }
  const segments = decoded.split("/");
  if (
    decoded.includes("\0") ||
    segments.some(
      (segment) =>
        segment === "." ||
        segment === ".." ||
        segment.includes("\\") ||
        segment.includes("/"),
    )
  ) {
    sendText(res, 403, "forbidden\n");
    return;
  }

  const root = path.resolve(publicDir);
  const relative = decoded.replace(/^\/+/, "");
  let target = path.resolve(root, relative || "index.html");
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    sendText(res, 403, "forbidden\n");
    return;
  }

  let stat;
  try {
    stat = await fs.stat(target);
    if (stat.isDirectory()) {
      target = path.join(target, "index.html");
      stat = await fs.stat(target);
    }
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    const wantsHtml =
      pathname === "/" ||
      String(req.headers.accept || "").includes("text/html");
    if (wantsHtml) {
      sendText(res, 404, friendlyMissingPage(), "text/html; charset=utf-8");
    } else {
      sendText(res, 404, "not found\n");
    }
    return;
  }

  if (!stat.isFile()) {
    sendText(res, 404, "not found\n");
    return;
  }

  let realTarget;
  let realRoot;
  try {
    [realTarget, realRoot] = await Promise.all([
      fs.realpath(target),
      fs.realpath(root),
    ]);
  } catch {
    sendText(res, 404, "not found\n");
    return;
  }
  if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) {
    sendText(res, 403, "forbidden\n");
    return;
  }

  const body = await fs.readFile(realTarget);
  applySecurityHeaders(res);
  res.statusCode = 200;
  res.setHeader(
    "Content-Type",
    MIME_TYPES.get(path.extname(realTarget).toLowerCase()) ||
      "application/octet-stream",
  );
  res.setHeader("Content-Length", body.length);
  res.end(req.method === "HEAD" ? undefined : body);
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

  if (
    segments[1] === "ops" &&
    req.method === "POST" &&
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
    const snapshot = await context.store.getOverviewSnapshot();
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
    const valid = rawTopics.filter((name) => validTopicName(String(name || "")));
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
    if (req.method === "POST" && typeof context.store.invalidate === "function") {
      context.store.invalidate();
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
    (overviewIntervalMs < 1000 ? Math.max(overviewIntervalMs * 2, 120) : 15_000);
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
  };

  const server = http.createServer((req, res) => {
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

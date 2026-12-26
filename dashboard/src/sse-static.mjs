// [INPUT]: 依赖 node:fs/promises、node:path 与 ./peer-store.mjs 的 PeerStoreError 及 validRawFileName
// [OUTPUT]: 导出 HTTP 安全响应头构造器（含严格 CSP）、sendJson/sendJsonBuffer/sendText、支持 bootId Last-Event-ID 续传并在同 revision 跳过全量重发的 SSE 推流器及静态资源服务
// [POS]: dashboard/src 的流式传输与静态资产托管层，支持 /api/events?mode=patch 增量帧推送、异常连接清理与路径穿越防护
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import fs from "node:fs/promises";
import path from "node:path";

import { PeerStoreError, validRawFileName } from "./peer-store.mjs";

const TOPIC_STREAM_LIMIT = 400;
const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self' data:; frame-ancestors 'none'";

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

export function applySecurityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
}

export function sendJsonBuffer(res, statusCode, body, extraHeaders = {}) {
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

export function sendJson(res, statusCode, value, extraHeaders = {}) {
  if (res.writableEnded) return;
  sendJsonBuffer(res, statusCode, Buffer.from(JSON.stringify(value)), extraHeaders);
}

export function sendText(res, statusCode, value, contentType = "text/plain; charset=utf-8") {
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

  const safeWrite = (chunk) => {
    if (closed || res.writableEnded) return false;
    try {
      return res.write(chunk);
    } catch {
      closed = true;
      return false;
    }
  };

  return {
    isClosed: () => closed || res.writableEnded,
    send(eventName, data, id = null) {
      let frame = "";
      if (id !== null) frame += `id: ${id}\n`;
      frame += `event: ${eventName}\n`;
      frame += `data: ${JSON.stringify(data)}\n\n`;
      return safeWrite(frame);
    },
    sendFrame(frameBuffer) {
      return safeWrite(frameBuffer);
    },
    ping() {
      return safeWrite(": ping\n\n");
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

function parseResumeRequest(req, requestUrl) {
  const headerId = req.headers?.["last-event-id"];
  const queryId = requestUrl?.searchParams?.get("lastEventId");
  const rawId = String(headerId || queryId || "").trim();
  const queryBootId = String(
    requestUrl?.searchParams?.get("bootId") || "",
  ).trim();
  if (!rawId) return null;
  let bootId = queryBootId || null;
  let revisionText = rawId;
  const separator = rawId.lastIndexOf(":");
  if (separator > 0) {
    if (!bootId) bootId = rawId.slice(0, separator);
    revisionText = rawId.slice(separator + 1);
  }
  if (!/^\d+$/.test(revisionText)) return null;
  const revision = Number(revisionText);
  if (!Number.isInteger(revision) || revision <= 0) return null;
  return { bootId, revision };
}

export async function serveOverviewStream(req, res, store, options, requestUrl) {
  const sse = beginSse(req, res);
  const patchMode = requestUrl?.searchParams?.get("mode") === "patch";
  const resume = parseResumeRequest(req, requestUrl);
  let busy = false;
  let pending = false;
  let lastRevision = -1;
  let resumeAttempted = false;

  const emit = async (force = false) => {
    if (sse.isClosed()) return;
    if (busy) {
      pending = true;
      return;
    }
    busy = true;
    try {
      const snapshot = await store.getOverviewSnapshot();
      if (!resumeAttempted) {
        resumeAttempted = true;
        if (resume && resume.bootId && resume.bootId === snapshot.bootId) {
          if (resume.revision === snapshot.revision) {
            lastRevision = snapshot.revision;
            return;
          }
          if (typeof store.getPatchFramesSince === "function") {
            const catchUpFrames = store.getPatchFramesSince(
              resume.revision,
              snapshot.revision,
            );
            if (catchUpFrames && catchUpFrames.length > 0) {
              for (const frame of catchUpFrames) {
                sse.sendFrame(frame);
              }
              lastRevision = snapshot.revision;
              return;
            }
          }
        }
      }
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
  const unsubscribeOpsError =
    typeof options.subscribeOpsError === "function"
      ? options.subscribeOpsError((payload) => {
          sse.send("ops-error", payload);
        })
      : () => {};
  const overviewTimer = safeTimer(() => void emit(false), options.overviewIntervalMs, sse);
  const pingTimer = safeTimer(() => sse.ping(), options.heartbeatMs, sse);
  const cleanup = () => {
    unsubscribe();
    unsubscribeOpsError();
    clearInterval(overviewTimer);
    clearInterval(pingTimer);
  };
  res.on("close", cleanup);
  res.on("error", cleanup);
}

export async function serveTopicStream(req, res, store, topic, requestedFile, options) {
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
  const cleanup = () => {
    clearInterval(pollTimer);
    clearInterval(pingTimer);
  };
  res.on("close", cleanup);
  res.on("error", cleanup);
}

export async function serveStatic(req, res, publicDir, pathname) {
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

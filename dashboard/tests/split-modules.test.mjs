import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  collectArtifacts,
  computePeakConcurrency,
  median,
  orchestrationLabel,
} from "../src/orchestration-node.mjs";
import { PeerStore } from "../src/peer-store.mjs";
import {
  createProcInspector,
  isPeerScriptCommand,
  normalizeInspection,
} from "../src/proc-inspector.mjs";
import { createServer } from "../src/server.mjs";
import {
  applySecurityHeaders,
  sendJson,
  sendText,
  serveStatic,
} from "../src/sse-static.mjs";
import {
  PeerStoreError,
  aggregateUsage,
  assertRawFileName,
  assertTopicName,
  compactPreview,
  integerOrNull,
  parseKeyValue,
  parseStateJson,
  sortLogNames,
  validRawFileName,
  validTopicName,
} from "../src/store-parsers.mjs";

async function makeTempDir(t, prefix = "peer-split-test-") {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test("store-parsers: validates names, parses primitives/KV/state, sorts logs numerically, and aggregates usage", () => {
  assert.equal(validTopicName("claude-20261224.b1_ok"), true);
  assert.equal(validTopicName("."), false);
  assert.equal(validTopicName(".."), false);
  assert.equal(validTopicName("../escape"), false);
  assert.equal(validRawFileName("001-claude.log"), true);
  assert.equal(validRawFileName("a/b.log"), false);

  assert.throws(
    () => assertTopicName("../bad"),
    (err) => err instanceof PeerStoreError && err.statusCode === 400 && err.code === "INVALID_TOPIC",
  );
  assert.throws(
    () => assertRawFileName(".."),
    (err) => err instanceof PeerStoreError && err.statusCode === 400 && err.code === "INVALID_FILE",
  );

  assert.equal(integerOrNull(0), null);
  assert.equal(integerOrNull("-5"), null);
  assert.equal(integerOrNull("3.14"), null);
  assert.equal(integerOrNull(" 42 "), 42);

  assert.deepEqual(
    parseKeyValue("# comment\nagent = claude\ncwd=/tmp/a=b\ninvalid_line\n"),
    { agent: "claude", cwd: "/tmp/a=b" },
  );
  assert.equal(parseStateJson(""), null);
  assert.equal(parseStateJson("[1,2,3]"), null);
  assert.equal(parseStateJson("{corrupt"), null);
  assert.deepEqual(parseStateJson('{"status":"done","last_rc":0}'), {
    status: "done",
    last_rc: 0,
  });

  assert.deepEqual(
    sortLogNames(["10-claude.log", "2-claude.log", "1-codex.log", "02-a.log"]),
    ["1-codex.log", "02-a.log", "2-claude.log", "10-claude.log"],
  );
  assert.equal(compactPreview("  第一行\n\n  第二行  ", 6), "第一行 第…");

  assert.equal(aggregateUsage([{ usage: null }, {}]), null);
  const sum = aggregateUsage([
    {
      usage: {
        turns: 2,
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 20,
        cacheWriteTokens: 10,
        costUsd: 0.12,
        durationMs: 500,
      },
    },
    {
      usage: {
        turns: 1,
        inputTokens: 40,
        outputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0.03,
        durationMs: 250,
      },
    },
  ]);
  assert.equal(sum.turns, 3);
  assert.equal(sum.inputTokens, 140);
  assert.equal(sum.outputTokens, 60);
  assert.equal(sum.totalTokens, 200);
  assert.equal(sum.cacheReadTokens, 20);
  assert.equal(sum.cacheWriteTokens, 10);
  assert.equal(Number(sum.costUsd.toFixed(2)), 0.15);
});

test("proc-inspector: normalizes inspections, matches peer CLI commands, and inspects live process with lstart cache", async () => {
  assert.equal(normalizeInspection(false), null);
  assert.equal(normalizeInspection(true)?.alive, true);
  assert.equal(normalizeInspection({ unknown: true, error: "ps failed" })?.unknown, true);
  assert.equal(normalizeInspection({ stat: "X" }), null);

  const zomb = normalizeInspection({
    pid: "123",
    stat: "Z+",
    etime: "1-02:03:04",
    lstart: "Thu   Dec 24 20:00:00 2026",
    command: "/Users/expo/.local/bin/peer-bin ask",
  });
  assert.equal(zomb.pid, 123);
  assert.equal(zomb.zombie, true);
  assert.equal(zomb.elapsedSec, 86400 + 2 * 3600 + 3 * 60 + 4);
  assert.equal(zomb.lstart, "Thu Dec 24 20:00:00 2026");

  assert.equal(isPeerScriptCommand("/Users/expo/.local/bin/peer-bin ask"), true);
  assert.equal(isPeerScriptCommand("bash /Users/expo/scripts/peer-shim.sh fork"), true);
  assert.equal(isPeerScriptCommand("zsh /tmp/peer.sh discuss"), true);
  assert.equal(isPeerScriptCommand("node ./bin/peer-dashboard.mjs"), false);

  const inspector = createProcInspector({ cacheTtlMs: 5000 });
  const first = await inspector.inspectProcess(process.pid);
  const second = await inspector.inspectProcess(process.pid);
  assert.ok(first && !first.zombie);
  assert.equal(second?.lstart, first?.lstart);
  assert.equal(await inspector.inspectProcess(999_999_999), null);
  const children = await inspector.listChildren(process.pid);
  assert.equal(Array.isArray(children), true);
});

test("orchestration-node: computes unioned peak concurrency, medians, artifacts, and O(1) in-memory family discovery", async (t) => {
  assert.equal(orchestrationLabel("root-1", "root-1"), "root-1");
  assert.equal(orchestrationLabel("root-1.b2", "root-1"), "b2");
  assert.equal(median([]), 0);
  assert.equal(median([10, 30, 20]), 20);
  assert.equal(median([10, 20, 30, 40]), 25);

  // Overlapping spans for the SAME topic must NOT double-count peak concurrency!
  const peak = computePeakConcurrency([
    { topic: "root.b1", startMs: 100, endMs: 500 },
    { topic: "root.b1", startMs: 200, endMs: 450 },
    { topic: "root.b2", startMs: 250, endMs: 600 },
    { topic: "root.b3", startMs: 550, endMs: 700 },
  ]);
  assert.equal(peak, 2);

  const peerHome = await makeTempDir(t);
  const rootDir = path.join(peerHome, "topics", "root");
  const b1Dir = path.join(peerHome, "topics", "root.b1");
  const b2Dir = path.join(peerHome, "topics", "root.b1.c1");
  await fs.mkdir(rootDir, { recursive: true });
  await fs.mkdir(b1Dir, { recursive: true });
  await fs.mkdir(b2Dir, { recursive: true });
  await fs.writeFile(path.join(rootDir, "meta"), "agent=claude\n");
  await fs.writeFile(path.join(rootDir, "spawn-plan.md"), "# spawn\n");
  await fs.writeFile(path.join(rootDir, "discuss-r1.md"), "# discuss\n");
  await fs.writeFile(path.join(rootDir, "ignored.txt"), "nope\n");
  await fs.writeFile(path.join(b1Dir, "meta"), "agent=codex\n");
  await fs.writeFile(path.join(b1Dir, "parent"), "root\n");
  await fs.writeFile(path.join(b2Dir, "meta"), "agent=qoder\n");
  await fs.writeFile(path.join(b2Dir, "parent"), "root.b1\n");

  const artifacts = await collectArtifacts(rootDir);
  assert.equal(artifacts.length, 2);
  assert.deepEqual(
    artifacts.map((a) => a.name).sort(),
    ["discuss-r1.md", "spawn-plan.md"],
  );

  const store = new PeerStore({ peerHome, watch: true });
  t.after(() => store.close());
  // Populate in-memory _topicSummaries so collectFamilyNames exercises O(1) memory path
  const overview = await store.getOverview();
  const rootSummary = overview.topics.find((item) => item.name === "root");
  const family = await store.collectFamilyNames("root", rootSummary);
  assert.deepEqual(family, ["root", "root.b1", "root.b1.c1"]);
});

test("overview-snapshot & raw-tail: cold-start disk index reload/invalidation, delta patch ring, and incremental tail events", async (t) => {
  const peerHome = await makeTempDir(t);
  const tDir = path.join(peerHome, "topics", "alpha");
  const rawDir = path.join(tDir, "raw");
  await fs.mkdir(rawDir, { recursive: true });
  await fs.writeFile(path.join(tDir, "meta"), "agent=claude\ncwd=/tmp\n");
  await fs.writeFile(
    path.join(tDir, "state.json"),
    JSON.stringify({ topic: "alpha", agent: "claude", status: "done", last_rc: 0, turns: 1 }),
  );
  const logFile = path.join(rawDir, "001-claude.log");
  await fs.writeFile(
    logFile,
    '{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"step 1"}]}}\n',
  );

  const store1 = new PeerStore({ peerHome, watch: true });
  t.after(() => store1.close());
  const snap1 = await store1.getOverviewSnapshot();
  assert.equal(snap1.revision, 1);
  assert.equal(snap1.payload.bootId, store1.bootId);
  assert.equal(snap1.bootId, store1.bootId);
  assert.match(store1.bootId, /^[0-9a-f-]{36}$/);

  // O_APPEND target file seeded before capturing the disk index stamp
  const usagePath = path.join(tDir, "usage.jsonl");
  await fs.writeFile(
    usagePath,
    `${JSON.stringify({ turn: 1, input_tokens: 10, output_tokens: 5 })}\n`,
  );

  // Force flush disk index directly and verify a cold-started store hits the disk cache
  const entriesObj = {};
  const dStat = await fs.stat(tDir);
  const rStat = await fs.stat(rawDir);
  entriesObj.alpha = {
    summary: snap1.payload.topics[0],
    dirMtimeMs: dStat.mtimeMs,
    rawMtimeMs: rStat.mtimeMs,
    aiMtimeMs: 0,
    filesStamp: await store1._topicAppendFilesStamp(tDir),
  };
  await fs.mkdir(path.join(peerHome, "cache"), { recursive: true });
  await fs.writeFile(
    store1._diskIndexPath(),
    JSON.stringify({ version: 11, summariesDirMtimeMs: 0, entries: entriesObj }),
  );

  const store2 = new PeerStore({ peerHome, watch: true });
  t.after(() => store2.close());
  assert.notEqual(store2.bootId, store1.bootId);
  await store2._loadDiskIndexOnce();
  const hit = await store2._collectTopicWithDiskCache("alpha", true);
  assert.equal(hit.fromCache, true);

  // O_APPEND in-place growth keeps dir mtime intact but changes filesStamp -> cache miss
  const dirBeforeAppend = await fs.stat(tDir);
  await fs.appendFile(
    usagePath,
    `${JSON.stringify({ turn: 2, input_tokens: 20, output_tokens: 7 })}\n`,
  );
  await fs.utimes(tDir, dirBeforeAppend.atime, dirBeforeAppend.mtime);
  const appendMiss = await store2._collectTopicWithDiskCache("alpha", true);
  assert.equal(appendMiss.fromCache, false);
  assert.equal(appendMiss.summary.usage?.turns, 2);
  assert.equal(appendMiss.summary.usage?.totalTokens, 42);

  // Atomic temp+rename update (matching Go store.AtomicWriteFile) bumps dir mtime & invalidates disk cache
  await new Promise((r) => setTimeout(r, 15));
  const tmpState = path.join(tDir, "state.json.tmp");
  await fs.writeFile(
    tmpState,
    JSON.stringify({
      topic: "alpha",
      agent: "claude",
      status: "done",
      last_rc: 0,
      turns: 2,
      summary: "更新后的结论",
    }),
  );
  await fs.rename(tmpState, path.join(tDir, "state.json"));
  const miss = await store2._collectTopicWithDiskCache("alpha", false);
  assert.equal(miss.fromCache, false);
  assert.equal(miss.summary.displaySummary, "更新后的结论");

  // Patch ring omits unchanged config/locks/scopes on topic-only update and carries bootId
  store1.invalidate("alpha");
  const snap2 = await store1.getOverviewSnapshot();
  assert.equal(snap2.revision, 2);
  assert.equal(snap2.payload.bootId, store1.bootId);
  assert.match(
    snap2.sseFrame.toString("utf8"),
    new RegExp(`^id: ${store1.bootId}:2\\nevent: overview\\ndata: `),
  );
  const frames = store1.getPatchFramesSince(1, 2);
  assert.equal(frames?.length, 1);
  const frameText = frames[0].toString("utf8");
  assert.match(
    frameText,
    new RegExp(`^id: ${store1.bootId}:2\\nevent: patch\\ndata: `),
  );
  assert.match(frameText, new RegExp(`"bootId":"${store1.bootId}"`));
  assert.doesNotMatch(frameText, /"scopes":/);
  assert.equal(store1.getPatchFramesSince(99, 2), null);

  // Incremental _readLatestEventFast parses appended bytes without re-reading head, and resets on truncation
  const statA = await fs.stat(logFile);
  const ev1 = await store1._readLatestEventFast("alpha", "001-claude.log", statA);
  assert.equal(ev1?.kind, "thinking");

  await fs.appendFile(
    logFile,
    '{"type":"assistant","message":{"content":[{"type":"text","text":"final answer line"}]}}\n',
  );
  const statB = await fs.stat(logFile);
  const ev2 = await store1._readLatestEventFast("alpha", "001-claude.log", statB);
  assert.equal(ev2?.kind, "text");
  assert.match(ev2?.detail || ev2?.title || "", /final answer line/);

  // Truncate file to smaller size -> resets incremental cursor cleanly
  await fs.writeFile(
    logFile,
    '{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"after truncate"}]}}\n',
  );
  const statC = await fs.stat(logFile);
  const ev3 = await store1._readLatestEventFast("alpha", "001-claude.log", statC);
  assert.equal(ev3?.kind, "thinking");
  assert.match(ev3?.detail || ev3?.title || "", /after truncate/);
});

test("sse-static: enforces security headers, HEAD static semantics, symlink escape block, and Last-Event-ID patch catch-up", async (t) => {
  const pubDir = await makeTempDir(t, "peer-pub-");
  const outsideDir = await makeTempDir(t, "peer-outside-");
  await fs.writeFile(path.join(pubDir, "index.html"), "<!doctype html><title>ok</title>");
  await fs.writeFile(path.join(outsideDir, "secret.txt"), "top-secret");
  await fs.symlink(path.join(outsideDir, "secret.txt"), path.join(pubDir, "leak.txt"));

  const makeMockRes = () => {
    const headers = new Map();
    let endedBody = null;
    return {
      statusCode: 200,
      writableEnded: false,
      headers,
      setHeader(k, v) {
        headers.set(k.toLowerCase(), v);
      },
      end(body) {
        this.writableEnded = true;
        endedBody = body;
      },
      getBody: () => endedBody,
    };
  };

  // Security headers + double-send guard
  const res1 = makeMockRes();
  applySecurityHeaders(res1);
  assert.equal(res1.headers.get("x-frame-options"), "DENY");
  assert.equal(
    res1.headers.get("content-security-policy"),
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self' data:; frame-ancestors 'none'",
  );
  sendJson(res1, 201, { ok: true });
  sendText(res1, 500, "ignored after end");
  assert.equal(res1.statusCode, 201);

  // HEAD request suppresses body while setting Content-Length
  const resHead = makeMockRes();
  await serveStatic({ method: "HEAD" }, resHead, pubDir, "/index.html");
  assert.equal(resHead.statusCode, 200);
  assert.equal(resHead.getBody(), undefined);
  assert.ok(Number(resHead.headers.get("content-length")) > 10);

  // Symlink pointing outside publicDir is rejected with 403
  const resSym = makeMockRes();
  await serveStatic({ method: "GET" }, resSym, pubDir, "/leak.txt");
  assert.equal(resSym.statusCode, 403);

  // Last-Event-ID incremental catch-up over real HTTP SSE
  const peerHome = await makeTempDir(t, "peer-sse-home-");
  const tDir = path.join(peerHome, "topics", "t1");
  await fs.mkdir(tDir, { recursive: true });
  await fs.writeFile(path.join(tDir, "meta"), "agent=claude\n");

  const store = new PeerStore({ peerHome, watch: true });
  const srv = createServer({ store, publicDir: pubDir });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => srv.close(resolve));
    store.close();
  });
  const { port } = srv.address();

  const s1 = await store.getOverviewSnapshot();
  await fs.writeFile(
    path.join(tDir, "state.json"),
    JSON.stringify({ topic: "t1", agent: "claude", status: "done", last_rc: 0, turns: 3 }),
  );
  store.invalidate("t1");
  await store.getOverviewSnapshot();

  // Connect to /api/events?mode=patch: receives initial `event: overview`, then compact `event: patch` on mutation!
  const receivedFrames = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/api/events?mode=patch",
      },
      (res) => {
        let buf = "";
        let mutated = false;
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buf += chunk;
          if (!mutated && buf.includes("event: overview\n")) {
            mutated = true;
            void fs
              .writeFile(
                path.join(tDir, "state.json"),
                JSON.stringify({
                  topic: "t1",
                  agent: "claude",
                  status: "done",
                  last_rc: 0,
                  turns: 4,
                }),
              )
              .then(() => store.invalidate("t1"));
          }
          if (buf.includes("event: patch\n")) {
            req.destroy();
            resolve(buf);
          }
        });
      },
    );
    req.on("error", (err) => {
      if (err.code !== "ECONNRESET") reject(err);
    });
    req.end();
  });

  assert.match(receivedFrames, /event: overview\n/);
  assert.match(receivedFrames, /event: patch\n/);
});

test("sse-static skips the full overview when Last-Event-ID matches the current revision", async (t) => {
  const peerHome = await makeTempDir(t, "peer-sse-same-rev-");
  const tDir = path.join(peerHome, "topics", "t1");
  await fs.mkdir(tDir, { recursive: true });
  await fs.writeFile(path.join(tDir, "meta"), "agent=claude\n");
  const store = new PeerStore({ peerHome, watch: false });
  const server = createServer({
    store,
    peerHome,
    overviewIntervalMs: 60_000,
    heartbeatMs: 60_000,
    peerSh: "/missing/peer.sh",
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
    store.close();
  });
  const { port } = server.address();
  const initial = await store.getOverviewSnapshot();
  assert.equal(initial.revision, 1);

  const controller = new AbortController();
  const response = await fetch(
    `http://127.0.0.1:${port}/api/events?mode=patch`,
    {
      headers: { "Last-Event-ID": `${store.bootId}:${initial.revision}` },
      signal: controller.signal,
    },
  );
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const nextEvent = async () => {
    while (true) {
      const boundary = buffer.indexOf("\n\n");
      if (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (!block.trim() || block.startsWith(":")) continue;
        const parsed = { event: "message", id: null, data: null };
        const dataLines = [];
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith("event:")) parsed.event = line.slice(6).trim();
          else if (line.startsWith("id:")) parsed.id = line.slice(3).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
        }
        if (!dataLines.length) continue;
        parsed.data = JSON.parse(dataLines.join("\n"));
        return parsed;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("SSE stream ended");
      buffer += decoder.decode(value, { stream: true });
    }
  };

  // Wait until the stream registered its store change listener, then mutate.
  const deadline = Date.now() + 2000;
  while (store._changeListeners.size === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(store._changeListeners.size > 0);
  await fs.writeFile(
    path.join(tDir, "state.json"),
    JSON.stringify({ topic: "t1", status: "waiting", summary: "changed" }),
  );
  store.invalidate("t1");

  const first = await nextEvent();
  controller.abort();
  assert.equal(first.event, "patch");
  assert.equal(first.data.baseRevision, initial.revision);
  assert.equal(first.data.revision, initial.revision + 1);
});

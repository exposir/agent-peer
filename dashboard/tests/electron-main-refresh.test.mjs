import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAIN_PATH = path.resolve(HERE, "..", "electron", "main.mjs");

function functionBody(source, signature) {
  const start = source.indexOf(signature);
  assert.notEqual(start, -1, `missing ${signature}`);
  const brace = source.indexOf("{", start);
  let depth = 0;
  for (let index = brace; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(brace + 1, index);
    }
  }
  throw new Error(`unterminated function ${signature}`);
}

test("Electron main registers resume/focus/show wake refresh and throttled forceReconcile", async () => {
  const source = await fs.readFile(MAIN_PATH, "utf8");

  assert.match(source, /const WAKE_REFRESH_MIN_MS = 1000;/);
  assert.match(source, /let lastWakeRefreshAt = 0;/);
  assert.match(
    source,
    /powerMonitor\.on\("resume", refreshAfterWake\);/,
    "powerMonitor resume must trigger refreshAfterWake",
  );
  assert.match(
    source,
    /window\.on\("focus", refreshAfterWake\);/,
    "window focus must trigger refreshAfterWake",
  );
  assert.match(
    source,
    /window\.on\("show", refreshAfterWake\);/,
    "window show must trigger refreshAfterWake",
  );

  const body = functionBody(source, "function refreshAfterWake()");
  assert.match(body, /if \(!peerStore\) return;/);
  assert.match(
    body,
    /const now = Date\.now\(\);/,
    "refreshAfterWake must read the current clock",
  );
  assert.match(
    body,
    /if \(now - lastWakeRefreshAt < WAKE_REFRESH_MIN_MS\) return;/,
    "refreshAfterWake must throttle repeated wake/focus/show events",
  );
  assert.match(body, /lastWakeRefreshAt = now;/);
  assert.match(
    body,
    /peerStore\.forceReconcile\(\)/,
    "wake refresh must force reconciling stale snapshots",
  );
  assert.match(
    body,
    /refreshStatus\(\{ notifyWindow: true \}\)/,
    "wake refresh must notify the renderer after reconciling",
  );
});

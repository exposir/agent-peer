import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  DEFAULT_WINDOW_STATE,
  loadWindowState,
  normalizeWindowState,
  saveWindowState,
} from "../electron/window-state.mjs";

test("window state normalizes invalid values and round-trips through userData", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "peer-dashboard-window-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  assert.deepEqual(normalizeWindowState({ width: 10, height: "bad" }), {
    ...DEFAULT_WINDOW_STATE,
  });
  await saveWindowState(root, {
    width: 1200,
    height: 800,
    x: 20,
    y: 30,
    maximized: true,
  });
  assert.deepEqual(await loadWindowState(root), {
    width: 1200,
    height: 800,
    x: 20,
    y: 30,
    maximized: true,
  });
});

test("concurrent window-state saves use distinct temporary files", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "peer-dashboard-window-race-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  await Promise.all([
    saveWindowState(root, { width: 1200, height: 800, x: 1, y: 2 }),
    saveWindowState(root, { width: 1300, height: 810, x: 3, y: 4 }),
  ]);
  const state = await loadWindowState(root);
  assert.ok(
    (state.width === 1200 && state.height === 800) ||
      (state.width === 1300 && state.height === 810),
  );
});

// [INPUT]: 依赖 node:fs/promises 与 node:path
// [OUTPUT]: 导出 normalizeWindowState、captureWindowState、loadWindowState 与原子临时文件写入的 saveWindowState
// [POS]: dashboard/electron 的窗口尺寸与坐标持久化层，读写 userData 目录下的 window-state.json
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import fs from "node:fs/promises";
import path from "node:path";

export const DEFAULT_WINDOW_STATE = Object.freeze({
  width: 1180,
  height: 780,
  x: null,
  y: null,
  maximized: false,
});

const MIN_WIDTH = 820;
const MIN_HEIGHT = 560;
const MAX_DIMENSION = 8192;
let temporarySequence = 0;

function integerOrNull(value, min, max) {
  const number = Number(value);
  return Number.isInteger(number) && number >= min && number <= max
    ? number
    : null;
}

export function normalizeWindowState(value = {}) {
  const width = integerOrNull(value.width, MIN_WIDTH, MAX_DIMENSION);
  const height = integerOrNull(value.height, MIN_HEIGHT, MAX_DIMENSION);
  const x = integerOrNull(value.x, -MAX_DIMENSION, MAX_DIMENSION);
  const y = integerOrNull(value.y, -MAX_DIMENSION, MAX_DIMENSION);
  return {
    width: width ?? DEFAULT_WINDOW_STATE.width,
    height: height ?? DEFAULT_WINDOW_STATE.height,
    x,
    y,
    maximized: Boolean(value.maximized),
  };
}

function statePath(userDataDir) {
  return path.join(userDataDir, "window-state.json");
}

export async function loadWindowState(userDataDir) {
  try {
    const value = JSON.parse(await fs.readFile(statePath(userDataDir), "utf8"));
    return normalizeWindowState(value);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR" || error instanceof SyntaxError) {
      return normalizeWindowState();
    }
    throw error;
  }
}

export async function saveWindowState(userDataDir, value) {
  const target = statePath(userDataDir);
  temporarySequence += 1;
  const temporary = `${target}.${process.pid}.${temporarySequence}.tmp`;
  await fs.mkdir(userDataDir, { recursive: true });
  await fs.writeFile(temporary, `${JSON.stringify(normalizeWindowState(value))}\n`);
  await fs.rename(temporary, target);
}

export function captureWindowState(browserWindow) {
  if (!browserWindow || browserWindow.isDestroyed()) {
    return normalizeWindowState();
  }
  const maximized = browserWindow.isMaximized();
  const bounds = browserWindow.getNormalBounds?.() || browserWindow.getBounds();
  return normalizeWindowState({ ...bounds, maximized });
}

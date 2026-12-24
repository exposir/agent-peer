// [INPUT]: 依赖 node:os 与 node:path
// [OUTPUT]: 导出 buildGuiPath 与 installGuiPath，为 macOS GUI 启动的 Electron 进程补齐 Homebrew/系统与 ~/.local/bin PATH
// [POS]: dashboard/electron 的环境变量自举层，确保主进程与子命令能定位 peer-bin、git、ps 与 lsof
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import os from "node:os";
import path from "node:path";

const MAC_GUI_PATH = [
  "/opt/homebrew/bin",
  "/opt/homebrew/sbin",
  "/usr/local/bin",
  "/usr/local/sbin",
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
];

function uniquePathEntries(entries) {
  const seen = new Set();
  const result = [];
  for (const entry of entries) {
    const value = String(entry || "").trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

export function buildGuiPath(existingPath = "", options = {}) {
  const platform = options.platform || process.platform;
  const homeDir = options.homeDir || os.homedir();
  const separator = options.delimiter || path.delimiter;

  if (platform !== "darwin") return existingPath;

  const homeBins = [
    path.join(homeDir, ".local", "bin"),
    path.join(homeDir, ".npm-global", "bin"),
    path.join(homeDir, ".volta", "bin"),
    path.join(homeDir, ".bun", "bin"),
    path.join(homeDir, ".cargo", "bin"),
    path.join(homeDir, "Library", "pnpm"),
  ];
  const existing = String(existingPath || "").split(separator);
  return uniquePathEntries([...MAC_GUI_PATH, ...homeBins, ...existing]).join(separator);
}

export function installGuiPath(env = process.env, options = {}) {
  if ((options.platform || process.platform) !== "darwin") return env.PATH || "";
  env.PATH = buildGuiPath(env.PATH || "", { ...options, platform: "darwin" });
  return env.PATH;
}

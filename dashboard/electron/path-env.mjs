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

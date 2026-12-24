// [INPUT]: 无外部依赖，纯同构 ES Module
// [OUTPUT]: 导出 parseTimestamp、formatDuration、formatRelativeTime、formatDateTime、formatBytes 与 displayValue
// [POS]: dashboard/src 的前后端共享格式化真源，同时被 Electron 托盘模块与前端 web/src/lib/format.ts 复用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

/**
 * Parse an ISO-like timestamp without throwing.
 *
 * @param {unknown} value
 * @returns {Date | null}
 */
export function parseTimestamp(value) {
  if (value === null || value === undefined || value === "") return null;
  const date = new Date(/** @type {string | number | Date} */ (value));
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Format a duration in seconds for dense dashboard telemetry.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function formatDuration(value) {
  if (value === null || value === undefined || value === "") return "—";
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m ${String(Math.floor(seconds % 60)).padStart(2, "0")}s`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
  }
  const days = Math.floor(hours / 24);
  return `${days}d ${String(hours % 24).padStart(2, "0")}h`;
}

/**
 * Format a relative timestamp.
 *
 * @param {unknown} value
 * @param {number | string | Date} [now]
 * @returns {string}
 */
export function formatRelativeTime(value, now = Date.now()) {
  const date = parseTimestamp(value);
  if (!date) {
    if (value === null || value === undefined || value === "") return "—";
    return String(value);
  }
  const nowMs =
    now instanceof Date ? now.getTime() : new Date(now).getTime();
  if (!Number.isFinite(nowMs)) return "—";
  const seconds = Math.max(0, Math.floor((nowMs - date.getTime()) / 1000));
  if (seconds < 10) return "刚刚";
  if (seconds < 60) return `${seconds}s 前`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m 前`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h 前`;
  return `${Math.floor(seconds / 86400)}d 前`;
}

/**
 * Format a timestamp for local dashboard metadata.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function formatDateTime(value) {
  const date = parseTimestamp(value);
  if (!date) {
    if (value === null || value === undefined || value === "") return "—";
    return String(value);
  }
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(date);
}

/**
 * Format a byte count.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function formatBytes(value) {
  if (value === null || value === undefined || value === "") return "—";
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${Math.floor(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let amount = bytes / 1024;
  let unit = units[0];
  for (let index = 1; index < units.length && amount >= 1024; index += 1) {
    amount /= 1024;
    unit = units[index];
  }
  return `${amount >= 10 ? amount.toFixed(0) : amount.toFixed(1)} ${unit}`;
}

/**
 * Render a value for display without turning null into the string "null".
 *
 * @param {unknown} value
 * @param {string} [fallback]
 * @returns {string}
 */
export function displayValue(value, fallback = "未记录") {
  if (value === null || value === undefined) return fallback;
  const text = String(value).trim();
  return text || fallback;
}

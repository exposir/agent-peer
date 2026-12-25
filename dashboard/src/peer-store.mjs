// [INPUT]: 依赖 node:crypto、./store-parsers.mjs、./proc-inspector.mjs 及 topic-collector/raw-tail/overview-snapshot/orchestration-* 方法簇
// [OUTPUT]: 导出 PeerStore 核心状态引擎（含实例级 bootId 重启纪元）及全部公共解析器、进程探针与常量重导出契约
// [POS]: dashboard/src 的存储门面与 fs.watch 事件总线枢纽，聚合话题采集、增量快照、日志流与编排图能力
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { randomUUID } from "node:crypto";
import fsSync, { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { readBoard } from "./board-reader.mjs";
import { orchestrationFlowMethods } from "./orchestration-flow.mjs";
import {
  ORCH_MAX_DEPTH,
  orchestrationNodeMethods,
} from "./orchestration-node.mjs";
import { overviewSnapshotMethods } from "./overview-snapshot.mjs";
import {
  createProcInspector,
  isPeerScriptCommand,
  normalizeInspection,
  normalizeProcInspector,
} from "./proc-inspector.mjs";
import { rawTailMethods } from "./raw-tail.mjs";
import {
  DEADLOCK_GRACE_SEC,
  DEFAULT_PEER_HOME,
  PeerStoreError,
  RAW_TAIL_CHARS,
  STALLED_THRESHOLD_SEC,
  assertRawFileName,
  assertTopicName,
  integerOrNull,
  parseKeyValue,
  parsePlanMarkdown,
  parseTimestampMs,
  parseTranscript,
  parseUsageJsonl,
  readText,
  statOrNull,
  trimOrNull,
  validRawFileName,
  validTopicName,
} from "./store-parsers.mjs";
import { topicCollectorMethods } from "./topic-collector.mjs";

export {
  DEADLOCK_GRACE_SEC,
  DEFAULT_PEER_HOME,
  PeerStoreError,
  RAW_TAIL_CHARS,
  STALLED_THRESHOLD_SEC,
  createProcInspector,
  isPeerScriptCommand,
  normalizeProcInspector,
  parsePlanMarkdown,
  parseTimestampMs,
  parseTranscript,
  parseUsageJsonl,
  validRawFileName,
  validTopicName,
};

export class PeerStore {
  constructor(options = {}) {
    this.peerHome = path.resolve(
      options.peerHome ||
        process.env.PEER_HOME ||
        path.join(os.homedir(), ".peer"),
    );
    this.now = options.now || (() => new Date());
    this.bootId = randomUUID();
    this.procInspector = normalizeProcInspector(options.procInspector);
    this.maxParallel =
      integerOrNull(options.maxParallel ?? process.env.PEER_MAX_PARALLEL) || 10;
    this.reconcileIntervalMs =
      integerOrNull(options.reconcileIntervalMs) || 15_000;

    // Event-driven incremental index & zero-copy snapshot cache
    this._watching = false;
    this._watchers = [];
    this._changeListeners = new Set();
    this._notifyTimer = null;
    this._topicSummaries = new Map();
    this._activeTopics = new Set();
    this._dirtyTopics = new Set();
    this._topicsDirDirty = true;
    this._metaDirty = true;
    this._cachedConfig = null;
    this._cachedScopes = null;
    this._cachedLocks = null;
    this._lastContentBody = null;
    this._lastMetaJson = null;
    this._lastConfigJson = null;
    this._lastLocksJson = null;
    this._lastScopesJson = null;
    this._prevConfigRef = undefined;
    this._prevLocksRef = undefined;
    this._prevScopesRef = undefined;
    this._topicJsonByName = new Map();
    this._prevTopicObjByName = new Map();
    this._patchHistory = [];
    this._latestEventCache = new Map();
    this._diskIndexLoaded = false;
    this._diskIndexEntries = null;
    this._diskIndexSummariesDirMtimeMs = 0;
    this._diskIndexSaveTimer = null;
    this._overviewSnapshot = null;
    this._overviewInFlight = null;
    this._lastReconcileMs = 0;
    this._lastActiveRefreshMs = 0;
    this._revision = 0;
    this._orchCache = new Map();
    if (options.watch) {
      this.startWatch();
    }
  }

  onChange(listener) {
    if (typeof listener !== "function") return () => {};
    this._changeListeners.add(listener);
    return () => {
      this._changeListeners.delete(listener);
    };
  }

  _scheduleNotify() {
    if (this._changeListeners.size === 0 || this._notifyTimer) return;
    this._notifyTimer = setTimeout(() => {
      this._notifyTimer = null;
      for (const listener of [...this._changeListeners]) {
        try {
          listener();
        } catch {
          // ignore listener errors
        }
      }
    }, 80);
    this._notifyTimer.unref?.();
  }

  invalidate(topic = null) {
    if (topic && validTopicName(topic)) {
      this._dirtyTopics.add(topic);
    } else {
      this._topicsDirDirty = true;
      this._metaDirty = true;
    }
    this._orchCache.clear();
    this._scheduleNotify();
  }

  startWatch() {
    if (this._watching) return true;
    this._watching = true;
    this._topicsDirDirty = true;
    this._metaDirty = true;

    const handleEvent = (eventType, filename) => {
      const rel = String(filename || "").replace(/\\/g, "/");
      if (!rel) {
        this._topicsDirDirty = true;
        this._metaDirty = true;
        this._orchCache.clear();
        this._scheduleNotify();
        return;
      }
      if (rel.startsWith("cache/overview-index")) {
        return;
      }
      if (rel.startsWith("cache/summaries/")) {
        const base = path.basename(rel);
        const topic = base.endsWith(".json") ? base.slice(0, -5) : "";
        if (topic && validTopicName(topic)) {
          this._dirtyTopics.add(topic);
          this._scheduleNotify();
          return;
        }
      }
      if (rel === "topics" || rel.startsWith("topics/")) {
        const rest = rel.slice("topics/".length);
        const firstSep = rest.indexOf("/");
        const topic = firstSep >= 0 ? rest.slice(0, firstSep) : rest;
        if (topic && validTopicName(topic)) {
          this._dirtyTopics.add(topic);
          for (const [key, cached] of this._orchCache.entries()) {
            if (key === topic || cached.memberNames.includes(topic)) {
              this._orchCache.delete(key);
            }
          }
          if (firstSep < 0 || eventType === "rename") {
            this._topicsDirDirty = true;
          }
        } else {
          this._topicsDirDirty = true;
        }
      } else {
        this._metaDirty = true;
      }
      this._scheduleNotify();
    };

    try {
      if (existsSync(this.peerHome)) {
        const watcher = fsSync.watch(
          this.peerHome,
          { recursive: true, persistent: false },
          handleEvent,
        );
        watcher.on("error", () => {
          this._topicsDirDirty = true;
          this._metaDirty = true;
        });
        this._watchers.push(watcher);
      }
    } catch {
      try {
        const topicsRoot = path.join(this.peerHome, "topics");
        if (existsSync(topicsRoot)) {
          const watcher = fsSync.watch(
            topicsRoot,
            { persistent: false },
            (eventType, filename) =>
              handleEvent(eventType, filename ? `topics/${filename}` : "topics"),
          );
          watcher.on("error", () => {
            this._topicsDirDirty = true;
          });
          this._watchers.push(watcher);
        }
      } catch {
        // Ignore watch setup failure; periodic reconcile handles updates
      }
    }
    return true;
  }

  close() {
    this._watching = false;
    if (this._notifyTimer) {
      clearTimeout(this._notifyTimer);
      this._notifyTimer = null;
    }
    if (this._diskIndexSaveTimer) {
      clearTimeout(this._diskIndexSaveTimer);
      this._diskIndexSaveTimer = null;
    }
    for (const watcher of this._watchers) {
      try {
        watcher.close();
      } catch {
        // ignore close error
      }
    }
    this._watchers = [];
    this._changeListeners.clear();
    this._orchCache.clear();
  }

  nowMs() {
    const value = typeof this.now === "function" ? this.now() : this.now;
    if (value instanceof Date) return value.getTime();
    if (typeof value === "number") return value;
    const parsed = new Date(value).getTime();
    return Number.isNaN(parsed) ? Date.now() : parsed;
  }

  nowIso() {
    return new Date(this.nowMs()).toISOString();
  }

  topicDir(topic) {
    assertTopicName(topic);
    return path.join(this.peerHome, "topics", topic);
  }

  rawDir(topic) {
    return path.join(this.topicDir(topic), "raw");
  }

  rawFile(topic, file) {
    assertRawFileName(file);
    return path.join(this.rawDir(topic), file);
  }

  async inspectProcess(pid) {
    const numeric = integerOrNull(pid);
    if (!numeric) return null;
    return normalizeInspection(await this.procInspector.inspectProcess(numeric));
  }

  async getConfig() {
    return parseKeyValue(await readText(path.join(this.peerHome, "config")));
  }


  async getOverviewSnapshot() {
    if (this._overviewInFlight) return this._overviewInFlight;
    this._overviewInFlight = this._computeOverviewSnapshot().finally(() => {
      this._overviewInFlight = null;
    });
    return this._overviewInFlight;
  }

  async getOverview() {
    const snapshot = await this.getOverviewSnapshot();
    return snapshot.payload;
  }

  async getTopic(topic) {
    const record = await this._collectTopic(topic, { details: true });
    const boardRoot = await this.resolveRootTopic(topic);
    const board = await readBoard(path.join(this.peerHome, "topics", boardRoot));
    return {
      topic: record.summary,
      task: record.task,
      plan: record.plan,
      turns: record.turns,
      rounds: record.rounds,
      boardEntries: board.posts,
      boardTasks: board.tasks,
    };
  }

  async resolveRootTopic(topic) {
    let current = topic;
    const visited = new Set([topic]);
    for (let depth = 0; depth < ORCH_MAX_DEPTH; depth += 1) {
      const parent = trimOrNull(
        await readText(path.join(this.topicDir(current), "parent")),
      );
      if (!parent || !validTopicName(parent) || visited.has(parent)) break;
      const parentStat = await statOrNull(this.topicDir(parent));
      if (!parentStat?.isDirectory()) break;
      visited.add(parent);
      current = parent;
    }
    return current;
  }

}

Object.assign(
  PeerStore.prototype,
  topicCollectorMethods,
  rawTailMethods,
  overviewSnapshotMethods,
  orchestrationNodeMethods,
  orchestrationFlowMethods,
);

// [INPUT]: 依赖 node:crypto、./store-parsers.mjs、./proc-inspector.mjs、./worktree-prober.mjs 及 topic-collector/raw-tail/overview-snapshot/orchestration-* 方法簇
// [OUTPUT]: 导出 PeerStore 核心状态引擎（含实例级 bootId 重启纪元、worktree 物理探针、强制核验、快照超时保护与 Ensemble 托管话题访问拦截）及全部公共解析器、进程探针与常量重导出契约
// [POS]: dashboard/src 的存储门面与 fs.watch 自愈事件总线枢纽，聚合话题采集、增量快照、日志流与编排图能力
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
  isEnsembleManagedCwd,
  isEnsembleManagedScope,
  isEnsembleManagedTopic,
  isEnsembleManagedTopicName,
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
import { createWorktreeProber } from "./worktree-prober.mjs";

export {
  DEADLOCK_GRACE_SEC,
  DEFAULT_PEER_HOME,
  PeerStoreError,
  RAW_TAIL_CHARS,
  STALLED_THRESHOLD_SEC,
  createProcInspector,
  isEnsembleManagedCwd,
  isEnsembleManagedScope,
  isEnsembleManagedTopic,
  isEnsembleManagedTopicName,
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
    this.worktreeProber =
      options.worktreeProber ||
      createWorktreeProber({
        ttlMs: integerOrNull(options.worktreeProbeTtlMs) || 5_000,
        nowMs: () => this.nowMs(),
      });
    this.probeWorktree = (input) => this.worktreeProber.probe(input);
    this.maxParallel =
      integerOrNull(options.maxParallel ?? process.env.PEER_MAX_PARALLEL) || 10;
    this.reconcileIntervalMs =
      integerOrNull(options.reconcileIntervalMs) || 5_000;
    const overviewTimeoutMs = Number(options.overviewTimeoutMs);
    this.overviewTimeoutMs =
      Number.isFinite(overviewTimeoutMs) && overviewTimeoutMs > 0
        ? overviewTimeoutMs
        : 20_000;
    this.watchRetryBaseMs =
      integerOrNull(options.watchRetryBaseMs) || 500;
    this.watchRetryMaxMs =
      integerOrNull(options.watchRetryMaxMs) || 30_000;

    // Event-driven incremental index & zero-copy snapshot cache
    this._watching = false;
    this._watchers = [];
    this._watchRetryTimer = null;
    this._watchRetryAttempt = 0;
    this._changeListeners = new Set();
    this._notifyTimer = null;
    this._topicSummaries = new Map();
    this._topicFingerprints = new Map();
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
    this._worktreeReconcileDirty = false;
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

  forceReconcile() {
    this._topicsDirDirty = true;
    this._metaDirty = true;
    this._worktreeReconcileDirty = true;
    this.worktreeProber?.invalidate?.();
    this._orchCache.clear();
    this._scheduleNotify();
  }

  _handleWatchEvent(eventType, filename) {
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
        if (isEnsembleManagedTopicName(topic)) return;
        this._dirtyTopics.add(topic);
        this._scheduleNotify();
        return;
      }
    }
    if (rel === "topics" || rel.startsWith("topics/")) {
      const rest = rel.slice("topics/".length);
      const firstSep = rest.indexOf("/");
      const topic = firstSep >= 0 ? rest.slice(0, firstSep) : rest;
      if (topic && isEnsembleManagedTopicName(topic)) return;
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
    } else if (rel === "current" || rel.startsWith("current/")) {
      const rest = rel.slice("current/".length);
      const scope = rest.split("/")[0];
      if (scope && isEnsembleManagedScope(scope)) return;
      this._metaDirty = true;
    } else {
      this._metaDirty = true;
    }
    this._scheduleNotify();
  }

  _closeWatchers() {
    const watchers = this._watchers;
    this._watchers = [];
    for (const watcher of watchers) {
      try {
        watcher.close();
      } catch {
        // ignore close error
      }
    }
  }

  _scheduleWatcherRetry() {
    if (!this._watching || this._watchRetryTimer) return;
    const exponent = Math.min(this._watchRetryAttempt, 10);
    const delayMs = Math.min(
      this.watchRetryMaxMs,
      this.watchRetryBaseMs * 2 ** exponent,
    );
    this._watchRetryAttempt += 1;
    this._watchRetryTimer = setTimeout(() => {
      this._watchRetryTimer = null;
      if (!this._watching) return;
      this.forceReconcile();
      this._openWatcher();
    }, delayMs);
    this._watchRetryTimer.unref?.();
  }

  _handleWatcherFailure(watcher) {
    try {
      watcher.close();
    } catch {
      // ignore close error
    }
    this._watchers = this._watchers.filter((item) => item !== watcher);
    this.forceReconcile();
    this._scheduleWatcherRetry();
  }

  _openWatcher() {
    if (!this._watching) return false;
    this._closeWatchers();
    const onEvent = (eventType, filename) =>
      this._handleWatchEvent(eventType, filename);
    const attachError = (watcher) => {
      watcher.on("error", () => this._handleWatcherFailure(watcher));
    };
    try {
      if (existsSync(this.peerHome)) {
        const watcher = fsSync.watch(
          this.peerHome,
          { recursive: true, persistent: false },
          onEvent,
        );
        attachError(watcher);
        this._watchers.push(watcher);
        this._watchRetryAttempt = 0;
        return true;
      }
    } catch {
      // Fall through to a non-recursive topics-only watcher.
    }
    try {
      const topicsRoot = path.join(this.peerHome, "topics");
      if (existsSync(topicsRoot)) {
        const watcher = fsSync.watch(
          topicsRoot,
          { persistent: false },
          (eventType, filename) =>
            onEvent(eventType, filename ? `topics/${filename}` : "topics"),
        );
        attachError(watcher);
        this._watchers.push(watcher);
        this._watchRetryAttempt = 0;
        return true;
      }
    } catch {
      // Retry below with backoff.
    }
    this._scheduleWatcherRetry();
    return false;
  }

  startWatch() {
    if (this._watching) return true;
    this._watching = true;
    this._topicsDirDirty = true;
    this._metaDirty = true;
    this._watchRetryAttempt = 0;
    this._openWatcher();
    return true;
  }

  close() {
    this._watching = false;
    if (this._notifyTimer) {
      clearTimeout(this._notifyTimer);
      this._notifyTimer = null;
    }
    if (this._watchRetryTimer) {
      clearTimeout(this._watchRetryTimer);
      this._watchRetryTimer = null;
    }
    if (this._diskIndexSaveTimer) {
      clearTimeout(this._diskIndexSaveTimer);
      this._diskIndexSaveTimer = null;
    }
    this._closeWatchers();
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
    const dir = path.join(this.topicDir(topic), "raw");
    if (isEnsembleManagedTopicName(topic)) {
      throw new PeerStoreError(`topic not found: ${topic}`, 404, "TOPIC_NOT_FOUND");
    }
    return dir;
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


  _guardOverviewRun(promise) {
    const timeoutMs = this.overviewTimeoutMs;
    if (!(timeoutMs > 0)) return promise;
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(
          new PeerStoreError(
            "overview snapshot timed out",
            504,
            "OVERVIEW_TIMEOUT",
          ),
        );
      }, timeoutMs);
      timer.unref?.();
      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  async getOverviewSnapshot(options = {}) {
    const force = Boolean(options === true || options?.force);
    if (force) {
      this._topicsDirDirty = true;
      this._metaDirty = true;
      this._orchCache.clear();
    }
    while (this._overviewInFlight) {
      if (!force) return this._overviewInFlight;
      try {
        await this._overviewInFlight;
      } catch {
        // A prior compute failure must not starve the forced refresh.
      }
    }
    const guarded = this._guardOverviewRun(
      this._computeOverviewSnapshot({ force }),
    );
    this._overviewInFlight = guarded;
    guarded.then(
      () => {
        if (this._overviewInFlight === guarded) this._overviewInFlight = null;
      },
      () => {
        if (this._overviewInFlight === guarded) this._overviewInFlight = null;
      },
    );
    return guarded;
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
      if (
        !parent ||
        !validTopicName(parent) ||
        isEnsembleManagedTopicName(parent) ||
        visited.has(parent)
      ) {
        break;
      }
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

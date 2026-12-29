// [INPUT]: 依赖 node:fs/promises、node:path 与 ./store-parsers.mjs 的聚合及磁盘辅助函数
// [OUTPUT]: 导出 overviewSnapshotMethods（含 bootId 纪元、磁盘索引 v12 缓存（含 topic.model 与 roundTimes 语义）、Ensemble 托管话题与作用域全链路排除、话题文件指纹比对、仅针对未合入/worktree 话题的探针失效重采、getPatchFramesSince 增量补丁环与 _buildOverviewSnapshot）
// [POS]: dashboard/src 的全局概览快照与增量 SSE Patch 计算引擎，实现惰性 Buffer 序列化、O(变化量) 推送与存量话题指纹巡检
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import fs from "node:fs/promises";
import path from "node:path";

import {
  PeerStoreError,
  aggregateUsage,
  isEnsembleManagedCwd,
  isEnsembleManagedScope,
  isEnsembleManagedTopic,
  isEnsembleManagedTopicName,
  readdirOrEmpty,
  statOrNull,
  validTopicName,
} from "./store-parsers.mjs";

const DISK_INDEX_VERSION = 12;
const APPEND_WATCH_FILES = Object.freeze([
  "state.json",
  "meta",
  "branches",
  "merged",
  "closed",
  "parent",
  "fork_meta",
  "lock",
  "lock/pid",
  "lock/owner",
  "lock/info",
  "lock/phase",
  "lock/round",
  "board.jsonl",
  "tasks.json",
  "usage.jsonl",
  "board.db",
  "board.db-wal",
]);

function fingerprintMatches(left, right) {
  if (!left || !right) return false;
  return (
    Math.abs((left.dirMtimeMs || 0) - (right.dirMtimeMs || 0)) < 1 &&
    Math.abs((left.rawMtimeMs || 0) - (right.rawMtimeMs || 0)) < 1 &&
    left.filesStamp === right.filesStamp
  );
}

export const overviewSnapshotMethods = {
  _diskIndexPath() {
    return path.join(this.peerHome, "cache", "overview-index-v2.json");
  },

  async _loadDiskIndexOnce() {
    if (this._diskIndexLoaded || !this._watching) return;
    this._diskIndexLoaded = true;
    try {
      const raw = await fs.readFile(this._diskIndexPath(), "utf8");
      const parsed = JSON.parse(raw);
      if (
        parsed &&
        parsed.version === DISK_INDEX_VERSION &&
        parsed.entries &&
        typeof parsed.entries === "object"
      ) {
        const entries = {};
        for (const [name, entry] of Object.entries(parsed.entries)) {
          if (
            !validTopicName(name) ||
            isEnsembleManagedTopic(name, entry?.summary?.cwd)
          ) {
            continue;
          }
          entries[name] = entry;
        }
        this._diskIndexEntries = entries;
        this._diskIndexSummariesDirMtimeMs = Number(parsed.summariesDirMtimeMs) || 0;
      }
    } catch {
      this._diskIndexEntries = null;
    }
  },

  _scheduleSaveDiskIndex(entriesObj, summariesDirMtimeMs) {
    if (!this._watching) return;
    if (this._diskIndexSaveTimer) clearTimeout(this._diskIndexSaveTimer);
    this._diskIndexSaveTimer = setTimeout(async () => {
      this._diskIndexSaveTimer = null;
      if (!this._watching) return;
      try {
        const target = this._diskIndexPath();
        await fs.mkdir(path.dirname(target), { recursive: true });
        const tmp = `${target}.tmp.${process.pid}`;
        await fs.writeFile(
          tmp,
          JSON.stringify({
            version: DISK_INDEX_VERSION,
            summariesDirMtimeMs,
            entries: entriesObj,
          }),
        );
        await fs.rename(tmp, target);
      } catch {
        // Best-effort cache write; never fail live operations
      }
    }, 1500);
    this._diskIndexSaveTimer.unref?.();
  },

  async _topicAppendFilesStamp(dir) {
    const stats = await Promise.all(
      APPEND_WATCH_FILES.map((name) => statOrNull(path.join(dir, name))),
    );
    return stats
      .map((stat) => (stat ? `${stat.mtimeMs}:${stat.size}` : "0:0"))
      .join("|");
  },

  async _topicFingerprint(dir) {
    const [dirStat, rawStat, filesStamp] = await Promise.all([
      statOrNull(dir),
      statOrNull(path.join(dir, "raw")),
      this._topicAppendFilesStamp(dir),
    ]);
    if (!dirStat?.isDirectory()) return null;
    return {
      dirMtimeMs: dirStat.mtimeMs || 0,
      rawMtimeMs: rawStat?.mtimeMs || 0,
      filesStamp,
    };
  },

  async _collectTopicWithDiskCache(topic, summariesSame) {
    if (isEnsembleManagedTopicName(topic)) {
      throw new PeerStoreError(`topic not found: ${topic}`, 404, "TOPIC_NOT_FOUND");
    }
    let cached = this._diskIndexEntries?.[topic];
    if (cached && cached.summary) {
      if (isEnsembleManagedTopic(topic, cached.summary.cwd)) {
        delete this._diskIndexEntries[topic];
        cached = null;
      }
    }
    if (cached && cached.summary) {
      const s = cached.summary.status;
      if (s !== "running" && s !== "stalled" && s !== "deadlock") {
        const dir = this.topicDir(topic);
        const [dirStat, rawStat, aiStat, filesStamp] = await Promise.all([
          statOrNull(dir),
          statOrNull(path.join(dir, "raw")),
          summariesSame
            ? Promise.resolve(null)
            : statOrNull(path.join(this.peerHome, "cache", "summaries", `${topic}.json`)),
          this._topicAppendFilesStamp(dir),
        ]);
        if (!dirStat?.isDirectory()) {
          throw new PeerStoreError(`topic not found: ${topic}`, 404, "TOPIC_NOT_FOUND");
        }
        const rawMtimeMs = rawStat?.mtimeMs || 0;
        const aiMtimeMs = summariesSame
          ? cached.aiMtimeMs || 0
          : (aiStat?.mtimeMs || 0);
        if (
          Math.abs(dirStat.mtimeMs - cached.dirMtimeMs) < 1 &&
          Math.abs(rawMtimeMs - (cached.rawMtimeMs || 0)) < 1 &&
          Math.abs(aiMtimeMs - (cached.aiMtimeMs || 0)) < 1 &&
          cached.filesStamp === filesStamp
        ) {
          return {
            summary: cached.summary,
            dirMtimeMs: dirStat.mtimeMs,
            rawMtimeMs,
            aiMtimeMs,
            filesStamp,
            fromCache: true,
          };
        }
      }
    }
    const record = await this._collectTopic(topic);
    const dir = record.dir;
    const [dirStat, rawStat, aiStat, filesStamp] = await Promise.all([
      statOrNull(dir),
      statOrNull(path.join(dir, "raw")),
      statOrNull(path.join(this.peerHome, "cache", "summaries", `${topic}.json`)),
      this._topicAppendFilesStamp(dir),
    ]);
    return {
      summary: record.summary,
      dirMtimeMs: dirStat?.mtimeMs || 0,
      rawMtimeMs: rawStat?.mtimeMs || 0,
      aiMtimeMs: aiStat?.mtimeMs || 0,
      filesStamp,
      fromCache: false,
    };
  },

  getPatchFramesSince(fromRevision, toRevision) {
    if (
      !Number.isInteger(fromRevision) ||
      fromRevision <= 0 ||
      fromRevision >= toRevision
    ) {
      return null;
    }
    const frames = [];
    let cursor = fromRevision;
    let totalBytes = 0;
    for (const item of this._patchHistory) {
      if (item.baseRevision === cursor) {
        frames.push(item.ssePatchFrame);
        totalBytes += item.ssePatchFrame.length;
        cursor = item.revision;
        if (cursor === toRevision) break;
      }
    }
    if (cursor !== toRevision || totalBytes > 128 * 1024) {
      return null;
    }
    return frames;
  },

  _buildOverviewSnapshot(topics, config, locks, scopes) {
    topics = topics.filter(
      (topic) => !isEnsembleManagedTopic(topic.name, topic.cwd),
    );
    locks = (locks || []).filter(
      (lock) => !isEnsembleManagedTopicName(lock.topic),
    );
    scopes = (scopes || []).filter(
      (entry) => !isEnsembleManagedScope(entry.scope),
    );
    topics.sort((left, right) => {
      const lu = left.updatedAt || "";
      const ru = right.updatedAt || "";
      if (ru !== lu) return ru > lu ? 1 : -1;
      return left.name.localeCompare(right.name);
    });

    let runningAndStalled = 0;
    let runningCount = 0;
    let stalledCount = 0;
    let deadlocksCount = 0;
    let unmergedCount = 0;
    let quotaFallbacks = 0;
    const byAgent = {};
    this._activeTopics.clear();

    const currentNames = new Set();
    const upserts = [];
    const removed = [];

    for (const topic of topics) {
      currentNames.add(topic.name);
      if (topic.status === "running") {
        runningCount += 1;
        runningAndStalled += 1;
        this._activeTopics.add(topic.name);
      } else if (topic.status === "stalled") {
        stalledCount += 1;
        runningAndStalled += 1;
        this._activeTopics.add(topic.name);
      } else if (topic.status === "deadlock") {
        deadlocksCount += 1;
        this._activeTopics.add(topic.name);
      } else if (topic.status === "unmerged") {
        unmergedCount += 1;
      }
      quotaFallbacks += topic.quotaFallbackCount || 0;
      if (topic.agent) {
        byAgent[topic.agent] = (byAgent[topic.agent] || 0) + 1;
      }

      // Per-topic memoized JSON: only stringify topics whose object reference actually changed!
      const prevObj = this._prevTopicObjByName.get(topic.name);
      if (prevObj !== topic) {
        const nextJson = JSON.stringify(topic);
        const prevJson = this._topicJsonByName.get(topic.name);
        this._prevTopicObjByName.set(topic.name, topic);
        if (nextJson !== prevJson) {
          this._topicJsonByName.set(topic.name, nextJson);
          upserts.push(topic);
        }
      }
    }

    for (const oldName of [...this._topicJsonByName.keys()]) {
      if (!currentNames.has(oldName)) {
        this._topicJsonByName.delete(oldName);
        this._prevTopicObjByName.delete(oldName);
        removed.push(oldName);
      }
    }

    const concurrency = {
      running: runningAndStalled,
      limit: this.maxParallel,
    };
    const stats = {
      totalTopics: topics.length,
      running: runningCount,
      stalled: stalledCount,
      deadlocks: deadlocksCount,
      unmergedBranches: unmergedCount,
      quotaFallbacks,
      byAgent,
      usage: aggregateUsage(topics),
    };
    const configJson =
      config === this._prevConfigRef && this._lastConfigJson !== null
        ? this._lastConfigJson
        : JSON.stringify(config);
    const locksJson =
      locks === this._prevLocksRef && this._lastLocksJson !== null
        ? this._lastLocksJson
        : JSON.stringify(locks);
    const scopesJson =
      scopes === this._prevScopesRef && this._lastScopesJson !== null
        ? this._lastScopesJson
        : JSON.stringify(scopes);
    const configChanged = configJson !== this._lastConfigJson;
    const locksChanged = locksJson !== this._lastLocksJson;
    const scopesChanged = scopesJson !== this._lastScopesJson;
    this._prevConfigRef = config;
    this._prevLocksRef = locks;
    this._prevScopesRef = scopes;

    const headMetaJson = JSON.stringify({
      peerHome: this.peerHome,
      bootId: this.bootId,
      concurrency,
      stats,
    });

    if (
      this._overviewSnapshot &&
      upserts.length === 0 &&
      removed.length === 0 &&
      !configChanged &&
      !locksChanged &&
      !scopesChanged &&
      this._lastMetaJson === headMetaJson
    ) {
      return this._overviewSnapshot;
    }

    const baseRevision = this._revision;
    this._revision += 1;
    const revision = this._revision;
    this._lastMetaJson = headMetaJson;
    this._lastConfigJson = configJson;
    this._lastLocksJson = locksJson;
    this._lastScopesJson = scopesJson;
    const generatedAt = this.nowIso();

    const payload = {
      generatedAt,
      revision,
      bootId: this.bootId,
      peerHome: this.peerHome,
      concurrency,
      config,
      stats,
      locks,
      scopes,
      topics,
    };

    if (baseRevision > 0) {
      const patchPayload = {
        generatedAt,
        revision,
        baseRevision,
        bootId: this.bootId,
        concurrency,
        stats,
        upserts,
        removed,
      };
      if (configChanged) patchPayload.config = config;
      if (locksChanged) patchPayload.locks = locks;
      if (scopesChanged) patchPayload.scopes = scopes;
      const ssePatchFrame = Buffer.from(
        `id: ${this.bootId}:${revision}\nevent: patch\ndata: ${JSON.stringify(patchPayload)}\n\n`,
      );
      this._patchHistory.push({
        baseRevision,
        revision,
        ssePatchFrame,
      });
      if (this._patchHistory.length > 32) {
        this._patchHistory.shift();
      }
    }

    // Lazily materialize the full 600KB+ jsonBuffer / sseFrame ONLY when requested
    // by a full-snapshot consumer (GET /api/overview, first SSE frame, or legacy stream).
    // Live `?mode=patch` ticks pay 0 bytes of full-array JSON serialization!
    let cachedJsonBuffer = null;
    let cachedSseFrame = null;
    let topicJsonSnapshot = null;
    const captureTopicJsons = () => {
      if (!topicJsonSnapshot) {
        topicJsonSnapshot = topics.map((topic) => JSON.stringify(topic));
      }
      return topicJsonSnapshot;
    };
    const buildFullJsonBuffer = () => {
      if (!cachedJsonBuffer) {
        const headerObj = {
          generatedAt,
          revision,
          bootId: this.bootId,
          peerHome: this.peerHome,
          concurrency,
          config,
          stats,
          locks,
          scopes,
        };
        const headerStr = JSON.stringify(headerObj);
        const fullJson = `${headerStr.slice(0, -1)},"topics":[${captureTopicJsons().join(",")}]}`;
        cachedJsonBuffer = Buffer.from(fullJson);
      }
      return cachedJsonBuffer;
    };

    const bootId = this.bootId;
    this._overviewSnapshot = {
      revision,
      bootId,
      payload,
      get jsonBuffer() {
        return buildFullJsonBuffer();
      },
      get sseFrame() {
        if (!cachedSseFrame) {
          cachedSseFrame = Buffer.concat([
            Buffer.from(`id: ${bootId}:${revision}\nevent: overview\ndata: `),
            buildFullJsonBuffer(),
            Buffer.from("\n\n"),
          ]);
        }
        return cachedSseFrame;
      },
    };
    return this._overviewSnapshot;
  },

  async _computeOverviewSnapshot(options = {}) {
    const force = Boolean(options?.force);
    const topicsRoot = path.join(this.peerHome, "topics");
    const wallNowMs = Date.now();
    if (force) this.worktreeProber?.invalidate?.();

    // Fast path when watching & warm: O(1) zero-syscall hit!
    if (this._watching && this._overviewSnapshot) {
      const reconcileDue =
        force || wallNowMs - this._lastReconcileMs >= this.reconcileIntervalMs;
      const reconcileWorktrees = reconcileDue || this._worktreeReconcileDirty;
      if (reconcileWorktrees) {
        this._worktreeReconcileDirty = false;
        this.worktreeProber?.invalidate?.();
      }
      const hasLiveState =
        this._activeTopics.size > 0 ||
        Boolean(this._cachedLocks && this._cachedLocks.length > 0);
      const activeRefreshDue =
        force ||
        (hasLiveState && wallNowMs - this._lastActiveRefreshMs >= 1000);
      if (
        !reconcileDue &&
        !activeRefreshDue &&
        !this._topicsDirDirty &&
        !this._metaDirty &&
        this._dirtyTopics.size === 0
      ) {
        return this._overviewSnapshot;
      }

      const toRefresh = new Set(
        [...this._dirtyTopics].filter(
          (name) => !isEnsembleManagedTopicName(name),
        ),
      );
      this._dirtyTopics.clear();
      if (activeRefreshDue || reconcileDue) {
        this._lastActiveRefreshMs = wallNowMs;
        for (const activeName of this._activeTopics) {
          toRefresh.add(activeName);
        }
      }

      let scannedFingerprints = new Map();
      if (this._topicsDirDirty || reconcileDue) {
        this._topicsDirDirty = false;
        this._lastReconcileMs = wallNowMs;
        const entries = await readdirOrEmpty(topicsRoot);
        const onDisk = new Set(
          entries
            .filter(
              (entry) =>
                entry.isDirectory() &&
                validTopicName(entry.name) &&
                !isEnsembleManagedTopicName(entry.name),
            )
            .map((entry) => entry.name),
        );
        for (const cachedName of [...this._topicSummaries.keys()]) {
          const cachedSummary = this._topicSummaries.get(cachedName);
          if (
            !onDisk.has(cachedName) ||
            isEnsembleManagedTopic(cachedName, cachedSummary?.cwd)
          ) {
            this._topicSummaries.delete(cachedName);
            this._topicFingerprints.delete(cachedName);
            toRefresh.delete(cachedName);
          }
        }
        const diskNames = [...onDisk];
        const scanned = await Promise.all(
          diskNames.map(async (name) => [
            name,
            await this._topicFingerprint(this.topicDir(name)),
          ]),
        );
        scannedFingerprints = new Map(scanned);
        for (const [name, fingerprint] of scanned) {
          if (!fingerprint) {
            this._topicSummaries.delete(name);
            this._topicFingerprints.delete(name);
            toRefresh.delete(name);
            continue;
          }
          const cachedFingerprint = this._topicFingerprints.get(name);
          if (
            !this._topicSummaries.has(name) ||
            !fingerprintMatches(cachedFingerprint, fingerprint)
          ) {
            toRefresh.add(name);
          }
        }
      }

      if (reconcileWorktrees) {
        for (const [name, summary] of this._topicSummaries) {
          if (
            summary &&
            (summary.status === "unmerged" ||
              summary.worktreePath ||
              summary.worktreeBranch)
          ) {
            toRefresh.add(name);
          }
        }
      }

      if (toRefresh.size > 0) {
        await Promise.all(
          [...toRefresh].map(async (name) => {
            try {
              // Capture the pre-collect fingerprint so a write racing the read
              // triggers a second reconcile instead of bookmarking stale data.
              const preFingerprint =
                scannedFingerprints.get(name) ||
                (await this._topicFingerprint(this.topicDir(name)));
              const record = await this._collectTopic(name);
              this._topicSummaries.set(name, record.summary);
              if (preFingerprint) {
                this._topicFingerprints.set(name, preFingerprint);
              } else {
                this._topicFingerprints.delete(name);
              }
            } catch (error) {
              if (error?.code === "TOPIC_NOT_FOUND") {
                this._topicSummaries.delete(name);
                this._topicFingerprints.delete(name);
              } else {
                throw error;
              }
            }
          }),
        );
      }

      const needMeta =
        this._metaDirty ||
        reconcileDue ||
        this._cachedConfig === null ||
        this._cachedScopes === null ||
        this._cachedLocks === null;
      const needLocks =
        needMeta ||
        ((activeRefreshDue || reconcileDue) &&
          this._cachedLocks &&
          this._cachedLocks.length > 0);
      if (needMeta) {
        this._metaDirty = false;
        const [config, locks, scopes] = await Promise.all([
          this.getConfig(),
          this.getResourceLocks(),
          this.getScopes(),
        ]);
        this._cachedConfig = config;
        this._cachedLocks = locks;
        this._cachedScopes = scopes;
      } else if (needLocks) {
        this._cachedLocks = await this.getResourceLocks();
      }

      return this._buildOverviewSnapshot(
        [...this._topicSummaries.values()],
        this._cachedConfig,
        this._cachedLocks,
        this._cachedScopes,
      );
    }

    // Cold start or unwatched mode: full scan (accelerated by validated disk index when watching)
    await this._loadDiskIndexOnce();
    const entries = await readdirOrEmpty(topicsRoot);
    const topicNames = entries
      .filter(
        (entry) =>
          entry.isDirectory() &&
          validTopicName(entry.name) &&
          !isEnsembleManagedTopicName(entry.name),
      )
      .map((entry) => entry.name);

    const summariesDirStat = this._watching
      ? await statOrNull(path.join(this.peerHome, "cache", "summaries"))
      : null;
    const summariesDirMtimeMs = summariesDirStat?.mtimeMs || 0;
    const summariesSame =
      Boolean(this._diskIndexEntries) &&
      Math.abs(summariesDirMtimeMs - this._diskIndexSummariesDirMtimeMs) < 1;

    const collectVisible = async (name) => {
      try {
        return this._watching
          ? await this._collectTopicWithDiskCache(name, summariesSame)
          : await this._collectTopic(name);
      } catch (error) {
        if (error?.code === "TOPIC_NOT_FOUND") return null;
        throw error;
      }
    };
    const [rawRecords, config, locks, scopes] = await Promise.all([
      Promise.all(topicNames.map((name) => collectVisible(name))),
      this.getConfig(),
      this.getResourceLocks(),
      this.getScopes(),
    ]);
    const records = rawRecords.filter(Boolean);

    this._topicSummaries.clear();
    this._topicFingerprints.clear();
    const nextDiskEntries = this._watching ? {} : null;
    let anyColdMiss = false;
    for (const record of records) {
      this._topicSummaries.set(record.summary.name, record.summary);
      if (this._watching) {
        this._topicFingerprints.set(record.summary.name, {
          dirMtimeMs: record.dirMtimeMs || 0,
          rawMtimeMs: record.rawMtimeMs || 0,
          filesStamp: record.filesStamp || "",
        });
      }
      if (nextDiskEntries) {
        if (!record.fromCache) anyColdMiss = true;
        const s = record.summary.status;
        if (s !== "running" && s !== "stalled" && s !== "deadlock") {
          nextDiskEntries[record.summary.name] = {
            dirMtimeMs: record.dirMtimeMs || 0,
            rawMtimeMs: record.rawMtimeMs || 0,
            aiMtimeMs: record.aiMtimeMs || 0,
            filesStamp: record.filesStamp || "",
            summary: record.summary,
          };
        }
      }
    }
    if (nextDiskEntries && (anyColdMiss || !this._diskIndexEntries)) {
      this._diskIndexEntries = nextDiskEntries;
      this._diskIndexSummariesDirMtimeMs = summariesDirMtimeMs;
      this._scheduleSaveDiskIndex(nextDiskEntries, summariesDirMtimeMs);
    }
    this._cachedConfig = config;
    this._cachedLocks = locks;
    this._cachedScopes = scopes;
    this._topicsDirDirty = false;
    this._metaDirty = false;
    this._worktreeReconcileDirty = false;
    this._dirtyTopics.clear();
    this._lastReconcileMs = wallNowMs;
    this._lastActiveRefreshMs = wallNowMs;

    return this._buildOverviewSnapshot(
      records.map((record) => record.summary),
      config,
      locks,
      scopes,
    );
  },

};

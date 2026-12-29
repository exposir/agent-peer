// [INPUT]: 依赖 node:fs/promises、node:zlib、./store-parsers.mjs、./proc-inspector.mjs、./board-reader.mjs、./log-parser.mjs、./topic-summarizer.mjs 与 PeerStore 注入的 worktree 物理探针
// [OUTPUT]: 导出 readLogInitModel 与 topicCollectorMethods（getScopes、getResourceLocks 与 _collectTopic 单话题状态合成器，排除 Ensemble 托管话题与作用域，结合物理探针区分 pending/branch-only/orphaned/unknown，按语义时间源计算 updatedAt，解析 fork_meta 输出 inheritFrom/readonly/sandboxMode 并在 meta.created 缺失时回落 fork_meta.created，兼容 .log.gz 压缩轮次并导出每轮 mtimeMs 精简数组 roundTimes，按 usage.jsonl > state.usage.model > 日志 init.model > 活跃态 config 回退解析 topic.model）
// [POS]: dashboard/src 的单话题元数据、死锁/超时/失败分类、AI 摘要指纹与轮次归档采集层
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";

import { readBoardSummaryFast } from "./board-reader.mjs";
import { detectAgent } from "./log-parser.mjs";
import {
  isPeerScriptCommand,
  normalizeInspection,
  normalizeSpaces,
} from "./proc-inspector.mjs";
import {
  DEADLOCK_GRACE_SEC,
  LOG_RE,
  PEER_STATES,
  PeerStoreError,
  STALLED_THRESHOLD_SEC,
  assertTopicName,
  compactPreview,
  integerOrNull,
  isEnsembleManagedCwd,
  isEnsembleManagedScope,
  isEnsembleManagedTopic,
  isEnsembleManagedTopicName,
  isoOrNull,
  nonEmptyLines,
  numberOrNull,
  parseKeyValue,
  parseLatestUsageModel,
  parsePlanMarkdown,
  parseStateJson,
  parseStateUsage,
  parseTimestampMs,
  parseTranscript,
  parseUsageJsonl,
  readText,
  readdirOrEmpty,
  sortLogNames,
  statOrNull,
  stripGzipSuffix,
  trimOrNull,
} from "./store-parsers.mjs";
import {
  buildSummaryFingerprint,
  extractFallbackSummary,
  readCachedAiSummary,
  readTopicPreviewHead,
} from "./topic-summarizer.mjs";

function roundNumberOfLog(name, fallbackIndex) {
  const parsed = Number.parseInt(name, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackIndex + 1;
}

const INIT_LOG_BYTES = 4096;

export async function readLogInitModel(filePath, agent) {
  if (!filePath) return null;
  let handle = null;
  try {
    handle = await fs.open(filePath, "r");
    const buffer = Buffer.alloc(INIT_LOG_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, INIT_LOG_BYTES, 0);
    if (bytesRead <= 0) return null;
    let bytes = buffer.subarray(0, bytesRead);
    if (filePath.endsWith(".gz")) {
      bytes = zlib.gunzipSync(bytes, {
        finishFlush: zlib.constants.Z_SYNC_FLUSH,
      });
    }
    for (const raw of bytes.toString("utf8").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      let payload;
      try {
        payload = JSON.parse(line);
      } catch {
        continue;
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        continue;
      }
      if (payload.event === "init") {
        const model = trimOrNull(payload.init?.model) || trimOrNull(payload.model);
        if (model) return model;
        continue;
      }
      if (payload.type === "system" && payload.subtype === "init") {
        const model =
          trimOrNull(payload.model) || trimOrNull(payload.message?.model);
        if (model) return model;
        continue;
      }
      const direct = trimOrNull(payload.model);
      if (direct) return direct;
    }
    return null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export const topicCollectorMethods = {
  async getScopes() {
    const root = path.join(this.peerHome, "current");
    const entries = await readdirOrEmpty(root);
    const scopes = [];
    for (const entry of entries.filter((item) => item.isDirectory())) {
      if (isEnsembleManagedScope(entry.name)) continue;
      const dir = path.join(root, entry.name);
      const files = await readdirOrEmpty(dir);
      const current = {};
      let lastAgent = null;
      let topics = [];
      for (const file of files.filter((item) => item.isFile())) {
        if (file.name === ".topics") {
          topics = nonEmptyLines(await readText(path.join(dir, file.name)));
          continue;
        }
        const value = trimOrNull(await readText(path.join(dir, file.name)));
        if (file.name === ".last") lastAgent = value;
        else if (!file.name.startsWith(".")) current[file.name] = value;
      }
      const sortedCurrent = Object.fromEntries(
        Object.entries(current).sort(([left], [right]) => left.localeCompare(right)),
      );
      const scopeEntry = {
        scope: entry.name,
        lastAgent,
        current: sortedCurrent,
      };
      if (topics.length > 0) scopeEntry.topics = topics;
      scopes.push(scopeEntry);
    }
    return scopes.sort((left, right) => left.scope.localeCompare(right.scope));
  },

  async getResourceLocks() {
    const root = path.join(this.peerHome, "res");
    const entries = await readdirOrEmpty(root);
    const locks = [];
    for (const entry of entries.filter((item) => item.isDirectory())) {
      const dir = path.join(root, entry.name);
      const pid = integerOrNull(await readText(path.join(dir, "pid")));
      let process = null;
      if (pid) {
        try {
          process = await this.inspectProcess(pid);
        } catch {
          process = null;
        }
      }
      const topic = trimOrNull(await readText(path.join(dir, "topic")));
      if (isEnsembleManagedTopicName(topic)) continue;
      locks.push({
        resource: entry.name,
        pid,
        alive: Boolean(process && !process.zombie),
        topic,
      });
    }
    return locks.sort((left, right) => left.resource.localeCompare(right.resource));
  },

  async _collectTopic(topic, options = {}) {
    assertTopicName(topic);
    if (isEnsembleManagedTopicName(topic)) {
      throw new PeerStoreError(`topic not found: ${topic}`, 404, "TOPIC_NOT_FOUND");
    }
    const dir = this.topicDir(topic);
    const dirStat = await statOrNull(dir);
    if (!dirStat || !dirStat.isDirectory()) {
      throw new PeerStoreError(`topic not found: ${topic}`, 404, "TOPIC_NOT_FOUND");
    }

    const rootEntries = await readdirOrEmpty(dir);
    const rawEntries = await readdirOrEmpty(path.join(dir, "raw"));
    const rootNames = new Set(rootEntries.map((entry) => entry.name));
    const rawNames = rawEntries.map((entry) => entry.name);
    const logNames = sortLogNames(
      rawNames.filter((name) => LOG_RE.test(name)),
    );
    const latestLogName = logNames.at(-1) || null;

    const hasRoot = (name) => rootNames.has(name);
    const [
      metaText,
      infoText,
      lockPidText,
      ownerText,
      phaseText,
      roundText,
      parentText,
      branchesText,
      mergedText,
      closedText,
      stateText,
      worktreeText,
      usageText,
      forkMetaText,
    ] = await Promise.all([
      hasRoot("meta") ? readText(path.join(dir, "meta")) : "",
      hasRoot("lock") ? readText(path.join(dir, "lock", "info")) : "",
      hasRoot("lock") ? readText(path.join(dir, "lock", "pid")) : "",
      hasRoot("lock") ? readText(path.join(dir, "lock", "owner")) : "",
      hasRoot("lock") ? readText(path.join(dir, "lock", "phase")) : "",
      hasRoot("lock") ? readText(path.join(dir, "lock", "round")) : "",
      hasRoot("parent") ? readText(path.join(dir, "parent")) : "",
      hasRoot("branches") ? readText(path.join(dir, "branches")) : "",
      hasRoot("merged") ? readText(path.join(dir, "merged")) : "",
      hasRoot("closed") ? readText(path.join(dir, "closed")) : "",
      hasRoot("state.json") ? readText(path.join(dir, "state.json")) : "",
      hasRoot("worktree") ? readText(path.join(dir, "worktree")) : "",
      hasRoot("usage.jsonl") ? readText(path.join(dir, "usage.jsonl")) : "",
      hasRoot("fork_meta") ? readText(path.join(dir, "fork_meta")) : "",
    ]);

    const meta = parseKeyValue(metaText);
    const info = parseKeyValue(infoText);
    const owner = parseKeyValue(ownerText);
    const phaseKv = parseKeyValue(phaseText);
    const round = parseKeyValue(roundText);
    const topicState = parseStateJson(stateText);
    const worktreeKv = parseKeyValue(worktreeText);
    const forkKv = parseKeyValue(forkMetaText);
    const forkMode = trimOrNull(forkKv.mode);
    const inheritFrom = trimOrNull(forkKv.inherit);
    const forkReadonlyRaw = trimOrNull(forkKv.readonly);
    const readonly =
      forkReadonlyRaw !== null
        ? !["0", "false", "no", "off"].includes(forkReadonlyRaw.toLowerCase())
        : forkMode === "readonly";
    const worktreeCleaned = Object.hasOwn(worktreeKv, "cleaned");
    const statePeerState = trimOrNull(topicState?.status);
    const peerState = PEER_STATES.has(statePeerState) ? statePeerState : null;
    const project = trimOrNull(topicState?.project);
    const goal = trimOrNull(topicState?.goal);
    const stateSummary = trimOrNull(topicState?.summary);
    const usage =
      parseUsageJsonl(usageText) || parseStateUsage(topicState?.usage);
    const rawWorktreeBranch = worktreeCleaned
      ? null
      : trimOrNull(worktreeKv.branch) || trimOrNull(topicState?.branch);
    const rawWorktreePath = worktreeCleaned
      ? null
      : trimOrNull(worktreeKv.path) || trimOrNull(topicState?.worktree);
    let worktreeBranch = rawWorktreeBranch;
    let worktreePath = rawWorktreePath;
    let worktreeState = null;
    const metaMissing = !rootNames.has("meta");
    const rawAgent = latestLogName ? detectAgent(latestLogName) : null;
    const agent =
      trimOrNull(meta.agent) ||
      trimOrNull(info.agent) ||
      (rawAgent && rawAgent !== "unknown" ? rawAgent : null);
    const cwd = trimOrNull(meta.cwd) || trimOrNull(info.cwd);
    const stateCwd = trimOrNull(topicState?.cwd);
    const stateWorktree = trimOrNull(topicState?.worktree);
    if (
      isEnsembleManagedCwd(cwd) ||
      isEnsembleManagedCwd(stateCwd) ||
      isEnsembleManagedCwd(trimOrNull(worktreeKv.path)) ||
      isEnsembleManagedCwd(stateWorktree) ||
      isEnsembleManagedTopic(topic, cwd || stateCwd)
    ) {
      throw new PeerStoreError(`topic not found: ${topic}`, 404, "TOPIC_NOT_FOUND");
    }
    const session = trimOrNull(meta.session);
    const created = trimOrNull(meta.created) || trimOrNull(forkKv.created);
    const repoName = cwd
      ? path.basename(cwd.replace(/[\\/]+$/, "")) || null
      : null;
    const parent = trimOrNull(parentText);
    const merged = trimOrNull(mergedText);
    const mergedAt = merged || trimOrNull(topicState?.merged_at);
    const closedAt = trimOrNull(closedText) || trimOrNull(topicState?.closed_at);
    const branches = nonEmptyLines(branchesText);
    const quotaNames = rawNames.filter((name) => name.endsWith(".quota"));
    const lockDir = path.join(dir, "lock");
    const lockDirStat = (await statOrNull(lockDir)) || null;
    const lockExists = Boolean(lockDirStat?.isDirectory());
    const lockAgeSec = lockDirStat
      ? Math.max(0, Math.floor((this.nowMs() - lockDirStat.mtimeMs) / 1000))
      : 0;
    const lockPid = integerOrNull(lockPidText);
    let process = null;
    if (lockExists && lockPid) {
      try {
        process = await this.inspectProcess(lockPid);
      } catch (error) {
        process = normalizeInspection({
          unknown: true,
          error: error?.message || "inspect error",
        });
      }
    }
    const processUnknown = Boolean(process?.unknown);
    const expectedStart = normalizeSpaces(owner.start);
    const ownerMismatch = Boolean(
      process &&
        !processUnknown &&
        expectedStart &&
        process.lstart &&
        expectedStart !== normalizeSpaces(process.lstart),
    );
    const processMatches =
      Boolean(process) &&
      !processUnknown &&
      !process.zombie &&
      !ownerMismatch &&
      isPeerScriptCommand(process.command);

    let deadlock = null;
    if (lockExists && !processUnknown) {
      if (lockPid && !processMatches) {
        deadlock = {
          pid: lockPid,
          lockAgeSec,
          reason: ownerMismatch ? "pid-reused" : "owner-dead",
        };
      } else if (!lockPid && lockAgeSec > DEADLOCK_GRACE_SEC) {
        deadlock = {
          pid: null,
          lockAgeSec,
          reason: "no-owner-timeout",
        };
      }
    }

    const latestLogStat = latestLogName
      ? await statOrNull(path.join(dir, "raw", latestLogName))
      : null;
    const latestBase = latestLogName
      ? path.join(dir, "raw", stripGzipSuffix(latestLogName))
      : null;
    const latestAnswerStat = latestBase
      ? await statOrNull(`${latestBase}.answer`)
      : null;
    const latestErrorStat = latestBase
      ? await statOrNull(`${latestBase}.err`)
      : null;
    const latestQuotaStat = latestBase
      ? await statOrNull(`${latestBase}.quota`)
      : null;
    const roundTimes = [];
    if (logNames.length > 0) {
      const roundStats = await Promise.all(
        logNames.map((logName) =>
          logName === latestLogName
            ? Promise.resolve(latestLogStat)
            : statOrNull(path.join(dir, "raw", logName)),
        ),
      );
      for (let index = 0; index < logNames.length; index += 1) {
        const mtimeMs = roundStats[index]?.mtimeMs;
        if (!Number.isFinite(mtimeMs)) continue;
        roundTimes.push({
          round: roundNumberOfLog(logNames[index], index),
          mtimeMs,
        });
      }
    }

    // TryMutex creates lock/ before writing pid; only a pidless lock without
    // lock/info yet is a genuine in-flight acquisition window.
    const startingLock = Boolean(lockExists && !lockPid && !trimOrNull(infoText));
    let running = null;
    if (
      lockExists &&
      !deadlock &&
      (startingLock || processMatches || processUnknown)
    ) {
      const phase = trimOrNull(phaseKv.phase);
      const outputMode =
        trimOrNull(info.output_mode) ||
        (agent === "qoder" ? "buffered" : "stream");
      const phaseRawFile =
        phaseKv.raw_file && LOG_RE.test(phaseKv.raw_file)
          ? phaseKv.raw_file
          : null;
      const currentRoundLogStat = phaseRawFile
        ? await statOrNull(path.join(dir, "raw", phaseRawFile))
        : latestLogStat;
      const phaseUpdatedSec = integerOrNull(phaseKv.updated);
      const phaseUpdatedMs = phaseUpdatedSec ? phaseUpdatedSec * 1000 : null;
      const anchorMs = phaseRawFile
        ? (currentRoundLogStat?.mtimeMs ??
            phaseUpdatedMs ??
            lockDirStat?.mtimeMs ??
            this.nowMs())
        : phase === "queue_resources" || phase === "starting"
          ? (phaseUpdatedMs ?? lockDirStat?.mtimeMs ?? this.nowMs())
          : (latestLogStat?.mtimeMs ?? lockDirStat?.mtimeMs ?? this.nowMs());
      const lastLogAgeSec = Math.max(
        0,
        Math.floor((this.nowMs() - anchorMs) / 1000),
      );
      const suppressStalled =
        processUnknown ||
        startingLock ||
        phase === "queue_resources" ||
        phase === "starting" ||
        phase === "finalizing" ||
        outputMode === "buffered";
      const stalled = !suppressStalled && lastLogAgeSec >= STALLED_THRESHOLD_SEC;
      const sid = integerOrNull(round.sid);
      const token = trimOrNull(round.token);
      let children = [];
      try {
        children = await this.procInspector.listChildren({
          peerHome: this.peerHome,
          sid,
          token,
          lockPid,
          agent,
          fastOnly: !options.details,
        });
      } catch {
        children = [];
      }
      const phaseElapsedSec =
        phaseUpdatedMs !== null
          ? Math.max(0, Math.floor((this.nowMs() - phaseUpdatedMs) / 1000))
          : null;
      running = {
        pid: lockPid,
        alive: !processUnknown,
        elapsedSec:
          phaseElapsedSec !== null &&
          (process?.elapsedSec == null || phaseElapsedSec <= process.elapsedSec + 2)
            ? phaseElapsedSec
            : (process?.elapsedSec ?? lockAgeSec),
        timeoutSec: numberOrNull(info.timeout),
        uses: String(info.uses || "")
          .split(/[,\s]+/)
          .filter(Boolean),
        phase,
        outputMode,
        inspectWarning: processUnknown ? (process?.error || "ps unavailable") : null,
        lastLogAgeSec,
        stalled,
        latestLogFile: phaseRawFile || latestLogName,
        sid,
        token,
        children: Array.isArray(children) ? children : [],
      };
    }

    const stateLastRc =
      topicState && typeof topicState.last_rc === "number" && Number.isInteger(topicState.last_rc)
        ? topicState.last_rc
        : null;
    const hasNonEmptyAnswer = Boolean(
      latestAnswerStat?.isFile() && latestAnswerStat.size > 0,
    );
    const hasError = Boolean(latestErrorStat?.isFile() && latestErrorStat.size > 0);
    const isResolvedMerged = Boolean(
      (parent && mergedAt) || statePeerState === "merged",
    );
    const isResolvedClosed = Boolean(closedAt || statePeerState === "closed");
    // Re-check real completion state:
    // 1. Merged / closed topics are resolved and must not stay red as historical failures.
    // 2. A round with state.last_rc === 0 and a non-empty .answer succeeded even if stderr had warnings.
    const rawFailed = Boolean(
      !isResolvedMerged &&
        !isResolvedClosed &&
        latestLogName &&
        !(stateLastRc === 0 && hasNonEmptyAnswer) &&
        (hasError ||
          !hasNonEmptyAnswer ||
          (stateLastRc !== null && stateLastRc !== 0)),
    );

    let failureReason = null;
    if (rawFailed && !deadlock && !running) {
      let latestErrHead = "";
      if (hasError && latestBase) {
        latestErrHead = (await readText(`${latestBase}.err`)).slice(0, 512);
      }
      const diagText = `${latestErrHead}\n${stateSummary || ""}`;
      if (stateLastRc === 4 || latestQuotaStat?.isFile()) {
        failureReason = "quota";
      } else if (
        stateLastRc === 5 ||
        /退出码\s*(?:124|142)|timed?\s*out|超时中断/i.test(diagText)
      ) {
        failureReason = "timeout";
      } else if (
        stateLastRc === 143 ||
        statePeerState === "interrupted" ||
        (!hasError &&
          !hasNonEmptyAnswer &&
          (stateLastRc === null || stateLastRc === 0))
      ) {
        failureReason = "interrupted";
      } else {
        failureReason = "error";
      }
    }

    if (
      !worktreeCleaned &&
      (rawWorktreePath || rawWorktreeBranch) &&
      !isResolvedMerged &&
      !isResolvedClosed
    ) {
      const probed =
        typeof this.probeWorktree === "function"
          ? await this.probeWorktree({
              worktreePath: rawWorktreePath,
              worktreeBranch: rawWorktreeBranch,
              worktreeRepo: trimOrNull(worktreeKv.repo),
            })
          : { state: "unknown" };
      if (probed?.state === "orphaned") {
        worktreePath = null;
        worktreeBranch = null;
        worktreeState = "orphaned";
      } else if (probed?.state === "branch-only") {
        worktreePath = null;
        worktreeBranch = rawWorktreeBranch;
        worktreeState = "branch-only";
      } else if (probed?.state === "pending" || probed?.state === "unknown") {
        worktreeState = probed.state;
      }
    }
    let sandboxMode = null;
    if (
      worktreePath ||
      worktreeBranch ||
      trimOrNull(worktreeKv.branch) ||
      trimOrNull(worktreeKv.path) ||
      forkMode === "worktree"
    ) {
      sandboxMode = "worktree";
    } else if (readonly) {
      sandboxMode = "readonly";
    } else if (parent) {
      sandboxMode = "shared";
    }
    const hasPendingWorktree =
      worktreeState === "pending" ||
      worktreeState === "branch-only" ||
      worktreeState === "unknown";
    let status = "idle";
    if (deadlock) status = "deadlock";
    else if (running?.stalled) status = "stalled";
    else if (running) status = "running";
    else if (isResolvedMerged) status = "merged";
    else if (isResolvedClosed) status = "idle";
    else if (rawFailed) status = "failed";
    else if (parent && !closedAt && hasPendingWorktree) status = "unmerged";

    let topicModel =
      parseLatestUsageModel(usageText) ||
      trimOrNull(topicState?.usage?.model);
    if (!topicModel) {
      const initLogName = running?.latestLogFile || latestLogName;
      if (initLogName) {
        topicModel = await readLogInitModel(
          path.join(dir, "raw", initLogName),
          agent,
        );
      }
    }
    if (
      !topicModel &&
      (status === "running" || status === "stalled") &&
      agent &&
      typeof this.getConfig === "function"
    ) {
      const config = await this.getConfig();
      const configAgent = detectAgent(`001-${agent}.log`);
      topicModel = trimOrNull(config[`${configAgent}_model`]);
    }

    const stateUpdatedMs = parseTimestampMs(topicState?.updated_at);
    const semanticFileNames = [
      "transcript.md",
      "usage.jsonl",
      "board.jsonl",
      "tasks.json",
      "task",
      "plan.md",
      "merged",
      "closed",
      "state.json",
    ];
    const statNames = [
      ...new Set([...semanticFileNames, "meta"]),
    ].filter((name) => rootNames.has(name));
    const touchedStats = await Promise.all(
      statNames.map((name) => statOrNull(path.join(dir, name))),
    );
    const statByName = new Map();
    const semanticCandidates = [];
    const pushSemantic = (value) => {
      if (Number.isFinite(value)) semanticCandidates.push(value);
    };
    pushSemantic(stateUpdatedMs);
    pushSemantic(latestLogStat?.mtimeMs);
    if (running !== null) pushSemantic(lockDirStat?.mtimeMs);
    for (let i = 0; i < statNames.length; i += 1) {
      const stat = touchedStats[i];
      if (!stat?.isFile()) continue;
      statByName.set(statNames[i], stat.mtimeMs);
      if (!semanticFileNames.includes(statNames[i])) continue;
      if (statNames[i] === "state.json" && stateUpdatedMs !== null) continue;
      pushSemantic(stat.mtimeMs);
    }
    let updatedMs = semanticCandidates.length
      ? Math.max(...semanticCandidates)
      : Number.NaN;
    if (!Number.isFinite(updatedMs)) {
      const createdMs = parseTimestampMs(created);
      const fallbackCandidates = [
        createdMs,
        statByName.get("meta"),
        dirStat.mtimeMs,
      ];
      const firstFallback = fallbackCandidates.find((value) =>
        Number.isFinite(value),
      );
      updatedMs = Number.isFinite(firstFallback) ? firstFallback : null;
    }

    const summaryFingerprint = buildSummaryFingerprint({
      turns: logNames.length,
      branchCount: branches.length,
      latestLogMtimeMs: latestLogStat?.mtimeMs || 0,
      transcriptMtimeMs: statByName.get("transcript.md") || 0,
      stateMtimeMs: statByName.get("state.json") || 0,
      taskMtimeMs: statByName.get("task") || 0,
    });
    const cachedAi = await readCachedAiSummary(this.peerHome, topic);
    const aiFresh = Boolean(
      cachedAi && cachedAi.fingerprint === summaryFingerprint,
    );
    let displayTitle = cachedAi?.title || null;
    let displaySummary = cachedAi?.digest || null;
    let summarySource = cachedAi ? "ai" : null;
    if (!displayTitle) {
      let previewHead = { taskText: "", transcriptHead: "" };
      if (!goal && (rootNames.has("task") || rootNames.has("transcript.md"))) {
        previewHead = await readTopicPreviewHead(dir);
      }
      const fallback = extractFallbackSummary({
        name: topic,
        repoName,
        goal,
        stateSummary,
        taskText: previewHead.taskText,
        transcriptHead: previewHead.transcriptHead,
        branches,
      });
      displayTitle = fallback.title;
      displaySummary = fallback.digest;
      summarySource = fallback.source;
    }

    const overviewGoal =
      !options.details && goal && goal.length > 240
        ? compactPreview(goal, 240)
        : goal;
    const overviewSummary =
      !options.details && stateSummary && stateSummary.length > 240
        ? compactPreview(stateSummary, 240)
        : stateSummary;

    let latestEvent = null;
    if (running?.latestLogFile) {
      const logStatForEvent =
        running.latestLogFile === latestLogName
          ? latestLogStat
          : await statOrNull(path.join(dir, "raw", running.latestLogFile));
      if (logStatForEvent?.isFile()) {
        latestEvent = await this._readLatestEventFast(
          topic,
          running.latestLogFile,
          logStatForEvent,
        );
      }
    }

    const summary = {
      name: topic,
      metaMissing,
      agent,
      model: topicModel,
      session,
      cwd,
      repoName,
      created,
      updatedAt: isoOrNull(updatedMs),
      turns: logNames.length,
      ...(roundTimes.length > 0 ? { roundTimes } : {}),
      parent,
      branches,
      merged,
      mergedAt,
      closedAt,
      hasPlan: rootNames.has("plan.md"),
      hasBoard: hasRoot("board.db") || hasRoot("board.jsonl"),
      boardSummary: await readBoardSummaryFast(dir, rootNames),
      quotaFallbackCount: quotaNames.length,
      status,
      failureReason: status === "failed" ? failureReason : null,
      lastRc: stateLastRc,
      deadlock,
      running,
      latestEvent,
      project,
      worktreeBranch,
      worktreePath,
      worktreeState,
      inheritFrom,
      readonly,
      sandboxMode,
      peerState,
      goal: overviewGoal,
      summary: overviewSummary,
      displayTitle,
      displaySummary,
      summarySource,
      summaryStale: !aiFresh,
      summaryModel: cachedAi?.model || null,
      summaryFingerprint,
      usage,
    };

    const record = {
      summary,
      dir,
      logNames,
      latestLogName,
    };

    if (options.details) {
      record.task = trimOrNull(await readText(path.join(dir, "task")));
      record.plan = parsePlanMarkdown(
        rootNames.has("plan.md")
          ? await readText(path.join(dir, "plan.md"))
          : null,
      );
      record.turns = parseTranscript(
        rootNames.has("transcript.md")
          ? await readText(path.join(dir, "transcript.md"))
          : "",
      );
      record.rounds = [];
      for (const logFile of logNames) {
        const logPath = path.join(dir, "raw", logFile);
        const companionBase = path.join(dir, "raw", stripGzipSuffix(logFile));
        const stat = await statOrNull(logPath);
        if (!stat?.isFile()) continue;
        const errPath = `${companionBase}.err`;
        const quotaPath = `${companionBase}.quota`;
        const answerPath = `${companionBase}.answer`;
        const [errStat, quotaStat, answerStat, errText] = await Promise.all([
          statOrNull(errPath),
          statOrNull(quotaPath),
          statOrNull(answerPath),
          readText(errPath),
        ]);
        record.rounds.push({
          round: Number.parseInt(logFile, 10) || record.rounds.length + 1,
          agent: detectAgent(logFile),
          logFile,
          logBytes: stat.size,
          mtime: isoOrNull(stat.mtimeMs),
          hasAnswer: Boolean(answerStat?.isFile()),
          hasError: Boolean(errStat?.isFile() && errStat.size > 0),
          hasQuotaFallback: Boolean(quotaStat?.isFile()),
          quotaFile: quotaStat?.isFile() ? path.basename(quotaPath) : null,
          errPreview: errText ? errText.slice(0, 500) : "",
        });
      }
    }

    return record;
  },

};

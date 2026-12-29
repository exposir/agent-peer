// [INPUT]: 依赖 node:path、./board-reader.mjs 的 parseUsageEntries 与 ./store-parsers.mjs 解析辅助及 Ensemble 托管话题判定
// [OUTPUT]: 导出编排常量/并发峰值统计器及 orchestrationNodeMethods（collectFamilyNames 排除 Ensemble 托管成员，_collectOrchestrationNode 采集单节点轮次时间跨度，.log.gz 轮次沿用去压缩后缀的 .answer/.err/.quota 旁路文件）
// [POS]: dashboard/src 的编排家族拓扑发现与单节点轮次时间跨度采集层，供 orchestration-flow.mjs 组装全局编排图
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import path from "node:path";

import { parseUsageEntries } from "./board-reader.mjs";
import {
  isEnsembleManagedTopicName,
  isoOrNull,
  parseTimestampMs,
  parseTranscript,
  readText,
  readdirOrEmpty,
  statOrNull,
  stripGzipSuffix,
  trimOrNull,
  validTopicName,
} from "./store-parsers.mjs";

export const ORCH_MAX_DEPTH = 8;
export const ARTIFACT_RE = /^(?:discuss|spawn)-[A-Za-z0-9._-]+\.md$/;
export const TASK_DONE_STATUSES = new Set(["done", "proved"]);
export const BRANCH_DONE_PEER_STATES = new Set(["merged", "closed", "verified", "done"]);
export const STAGE_LABELS = {
  dispatch: "调度分发",
  execute: "并行执行",
  board: "黑板协作",
  converge: "收敛收口",
};

// Go writes timestamps as "2006-01-02 15:04:05 MST" (CST on this host); V8's
// Date.parse reads bare "CST" as US Central (-06:00), so normalize explicitly.

export function orchestrationLabel(name, rootTopic) {
  if (name === rootTopic) return name;
  const prefix = `${rootTopic}.`;
  return name.startsWith(prefix) && name.length > prefix.length
    ? name.slice(prefix.length)
    : name;
}

export function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle];
  return Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

// Max distinct topics active at the same instant; intervals of the same topic
// are unioned so an active span plus a fallback span never inflates the count.
export function computePeakConcurrency(spans) {
  const events = [];
  for (const span of spans) {
    if (!Number.isFinite(span.startMs) || !Number.isFinite(span.endMs)) continue;
    const start = Math.min(span.startMs, span.endMs);
    const end = Math.max(span.startMs, span.endMs);
    events.push({ timeMs: start, topic: span.topic, delta: 1 });
    events.push({ timeMs: end, topic: span.topic, delta: -1 });
  }
  events.sort((left, right) => left.timeMs - right.timeMs || left.delta - right.delta);
  const activeByTopic = new Map();
  let activeTopics = 0;
  let peak = 0;
  for (const event of events) {
    const count = activeByTopic.get(event.topic) || 0;
    const next = count + event.delta;
    if (next <= 0) {
      if (count > 0) activeTopics -= 1;
      activeByTopic.delete(event.topic);
    } else {
      if (count === 0) activeTopics += 1;
      activeByTopic.set(event.topic, next);
    }
    if (activeTopics > peak) peak = activeTopics;
  }
  return peak;
}

export async function collectArtifacts(dir) {
  const entries = await readdirOrEmpty(dir);
  const names = entries
    .filter((entry) => entry.isFile() && ARTIFACT_RE.test(entry.name))
    .map((entry) => entry.name);
  const artifacts = await Promise.all(
    names.map(async (name) => {
      const stat = await statOrNull(path.join(dir, name));
      if (!stat?.isFile()) return null;
      return { name, bytes: stat.size, mtime: isoOrNull(stat.mtimeMs) };
    }),
  );
  return artifacts
    .filter(Boolean)
    .sort((left, right) => {
      const byTime = new Date(right.mtime || 0) - new Date(left.mtime || 0);
      return byTime || left.name.localeCompare(right.name);
    });
}


export const orchestrationNodeMethods = {
  async collectFamilyNames(rootTopic, rootSummary) {
    let nameSet;
    const parentByName = new Map();

    // O(1)-syscall fast path: reuse in-memory _topicSummaries when populated & clean!
    if (this._topicSummaries.size > 0 && !this._topicsDirDirty) {
      nameSet = new Set(
        [...this._topicSummaries.keys()].filter(
          (name) => !isEnsembleManagedTopicName(name),
        ),
      );
      for (const [name, item] of this._topicSummaries.entries()) {
        if (isEnsembleManagedTopicName(name)) continue;
        if (name === rootTopic) {
          parentByName.set(name, null);
        } else {
          const p = item.parent;
          parentByName.set(name, p && validTopicName(p) ? p : null);
        }
      }
    } else {
      const topicsRoot = path.join(this.peerHome, "topics");
      const entries = await readdirOrEmpty(topicsRoot);
      const names = entries
        .filter(
          (entry) =>
            entry.isDirectory() &&
            validTopicName(entry.name) &&
            !isEnsembleManagedTopicName(entry.name),
        )
        .map((entry) => entry.name);
      nameSet = new Set(names);
      await Promise.all(
        names.map(async (name) => {
          if (name === rootTopic) {
            parentByName.set(name, null);
            return;
          }
          const parent = trimOrNull(
            await readText(path.join(this.topicDir(name), "parent")),
          );
          parentByName.set(name, parent && validTopicName(parent) ? parent : null);
        }),
      );
    }
    const childrenByParent = new Map();
    const addChild = (parent, child) => {
      if (!parent || !child || parent === child) return;
      if (!childrenByParent.has(parent)) childrenByParent.set(parent, new Set());
      childrenByParent.get(parent).add(child);
    };
    for (const [name, parent] of parentByName) {
      if (parent) addChild(parent, name);
    }
    for (const branch of rootSummary.branches || []) {
      if (isEnsembleManagedTopicName(branch)) continue;
      if (nameSet.has(branch)) addChild(rootTopic, branch);
    }
    const family = new Set([rootTopic]);
    const queue = [rootTopic];
    while (queue.length) {
      const current = queue.shift();
      for (const child of childrenByParent.get(current) || []) {
        if (family.has(child)) continue;
        family.add(child);
        queue.push(child);
      }
    }
    return [...family].sort((left, right) => {
      if (left === rootTopic) return -1;
      if (right === rootTopic) return 1;
      return left.localeCompare(right);
    });
  },

  async _collectOrchestrationNode(record, context) {
    const { summary, dir, logNames, latestLogName } = record;
    const { rootTopic, nowMs } = context;
    const name = summary.name;
    const label = orchestrationLabel(name, rootTopic);
    const isRunning = summary.status === "running" || summary.status === "stalled";
    const [usageText, taskText] = await Promise.all([
      readText(path.join(dir, "usage.jsonl")),
      readText(path.join(dir, "task")),
    ]);
    const usageEntries = parseUsageEntries(usageText);
    const model =
      [...usageEntries].reverse().find((entry) => entry.model)?.model || null;

    const rawRounds = await Promise.all(
      logNames.map(async (logFile, index) => {
        const base = path.join(dir, "raw", logFile);
        const companionBase = path.join(dir, "raw", stripGzipSuffix(logFile));
        const [logStat, answerStat, errStat, quotaStat] = await Promise.all([
          statOrNull(base),
          statOrNull(`${companionBase}.answer`),
          statOrNull(`${companionBase}.err`),
          statOrNull(`${companionBase}.quota`),
        ]);
        const endCandidates = [
          logStat?.mtimeMs,
          answerStat?.mtimeMs,
          errStat?.mtimeMs,
        ].filter(Number.isFinite);
        const mtimeMs = endCandidates.length ? Math.max(...endCandidates) : null;
        let startMs = null;
        let endMs = null;
        if (Number.isFinite(mtimeMs)) {
          endMs = Math.round(mtimeMs);
          const birth = Number.isFinite(logStat?.birthtimeMs)
            ? Math.round(logStat.birthtimeMs)
            : null;
          startMs = birth !== null && birth > 0 && birth <= endMs ? birth : endMs - 1000;
          if (endMs - startMs < 1000) startMs = endMs - 1000;
        }
        return {
          round: Number.parseInt(logFile, 10) || index + 1,
          logFile,
          startMs,
          endMs,
          hasError: Boolean(errStat?.isFile() && errStat.size > 0),
          hasAnswerFile: Boolean(answerStat?.isFile()),
          hasAnswer: Boolean(answerStat?.isFile() && answerStat.size > 0),
          hasQuota: Boolean(quotaStat?.isFile()),
        };
      }),
    );
    const rawByRound = new Map(rawRounds.map((round) => [round.round, round]));
    const latestRound = rawRounds.at(-1)?.round ?? null;
    const spans = [];
    const validUsage = usageEntries.filter((entry) =>
      Number.isFinite(entry.timeMs),
    );

    if (validUsage.length > 0) {
      validUsage.forEach((entry, index) => {
        const round = entry.turn > 0 ? entry.turn : index + 1;
        const roundMeta = rawByRound.get(round);
        let status = "done";
        if (roundMeta?.hasError) status = "error";
        else if (roundMeta?.hasQuota) status = "fallback";
        const durationMs = Math.max(0, entry.durationMs);
        const endMs = entry.timeMs;
        spans.push({
          round,
          agent: entry.agent,
          model: entry.model,
          startMs: endMs - durationMs,
          endMs,
          status,
          tokens: entry.totalTokens,
          costUsd: entry.costUsd,
          logFile: roundMeta?.logFile || latestLogName || null,
          estimated: false,
        });
      });
    } else if (
      rawRounds.some(
        (round) =>
          Number.isFinite(round.startMs) && Number.isFinite(round.endMs),
      )
    ) {
      for (const round of rawRounds) {
        if (!Number.isFinite(round.startMs) || !Number.isFinite(round.endMs)) {
          continue;
        }
        let status = "done";
        if (round.hasError || (round.hasAnswerFile && !round.hasAnswer)) {
          status = "error";
        } else if (!round.hasAnswerFile) {
          status = isRunning && round.round === latestRound ? "running" : "error";
        } else if (round.hasQuota) {
          status = "fallback";
        }
        spans.push({
          round: round.round,
          agent: summary.agent || null,
          model,
          startMs: round.startMs,
          endMs: round.endMs,
          status,
          tokens: 0,
          costUsd: 0,
          logFile: round.logFile,
          estimated: true,
        });
      }
    } else {
      const transcriptTurns = parseTranscript(
        await readText(path.join(dir, "transcript.md")),
      );
      const timedTurns = transcriptTurns
        .map((turn, index) => ({
          index,
          timeMs: parseTimestampMs(turn.timestamp),
        }))
        .filter((turn) => turn.timeMs !== null);
      if (timedTurns.length > 0) {
        for (let index = 0; index < timedTurns.length; index += 1) {
          const current = timedTurns[index];
          const next = timedTurns[index + 1];
          const startMs = current.timeMs;
          let endMs = next && next.timeMs > startMs ? next.timeMs : startMs + 1000;
          if (endMs - startMs < 1000) endMs = startMs + 1000;
          spans.push({
            round: current.index + 1,
            agent: summary.agent || null,
            model,
            startMs,
            endMs,
            status: "done",
            tokens: 0,
            costUsd: 0,
            logFile: latestLogName || null,
            estimated: true,
          });
        }
      } else if (summary.session !== "anchor") {
        const updatedMs = parseTimestampMs(summary.updatedAt);
        if (updatedMs !== null) {
          spans.push({
            round: Math.max(1, summary.turns || 1),
            agent: summary.agent || null,
            model,
            startMs: updatedMs - 1000,
            endMs: updatedMs,
            status: "done",
            tokens: 0,
            costUsd: 0,
            logFile: latestLogName || null,
            estimated: true,
          });
        }
      }
    }

    if (isRunning) {
      const elapsedSec = Number.isFinite(summary.running?.elapsedSec)
        ? Math.max(0, summary.running.elapsedSec)
        : 0;
      const endMs = nowMs;
      const startMs = nowMs - Math.round(elapsedSec * 1000);
      spans.push({
        round: Math.max(1, summary.turns || 1),
        agent: summary.agent || null,
        model,
        startMs,
        endMs,
        status: "running",
        tokens: 0,
        costUsd: 0,
        logFile: latestLogName || null,
        estimated: false,
        active: true,
      });
    }

    const timeline = spans.map((span, index) => ({
      id: span.active ? `${name}:active` : `${name}:${span.round}:${index}`,
      topic: name,
      label: span.active ? `${label} · 运行中` : `${label} · R${span.round}`,
      round: span.round,
      agent: span.agent || summary.agent || null,
      model: span.model || model || null,
      startMs: span.startMs,
      endMs: span.endMs,
      durationMs: Math.max(0, span.endMs - span.startMs),
      status: span.status,
      tokens: span.tokens,
      costUsd: span.costUsd,
      logFile: span.logFile,
      estimated: Boolean(span.estimated),
    }));

    let startMs = null;
    let endMs = null;
    for (const item of timeline) {
      const start = Math.min(item.startMs, item.endMs);
      const end = Math.max(item.startMs, item.endMs);
      if (startMs === null || start < startMs) startMs = start;
      if (endMs === null || end > endMs) endMs = end;
    }
    const hasError =
      summary.status === "failed" ||
      rawRounds.some((round) => round.hasError) ||
      timeline.some((item) => item.status === "error");
    const parent =
      name === rootTopic
        ? null
        : summary.parent && validTopicName(summary.parent) && summary.parent !== name
          ? summary.parent
          : rootTopic;

    const node = {
      name,
      label,
      parent,
      role: name === rootTopic ? "root" : "branch",
      agent: summary.agent,
      model,
      status: summary.status,
      peerState: summary.peerState,
      goal: summary.goal,
      task: trimOrNull(taskText),
      summary: summary.summary,
      turns: summary.turns,
      durationMs:
        startMs !== null && endMs !== null ? Math.max(0, endMs - startMs) : 0,
      startAt: startMs !== null ? isoOrNull(startMs) : null,
      endAt: endMs !== null ? isoOrNull(endMs) : null,
      updatedAt: summary.updatedAt,
      worktreeBranch: summary.worktreeBranch,
      mergedAt: summary.mergedAt,
      closedAt: summary.closedAt,
      quotaFallbackCount: summary.quotaFallbackCount,
      isRunning,
      runningElapsedSec: isRunning ? (summary.running?.elapsedSec ?? null) : null,
      usage: summary.usage,
      taskIds: [],
      postCount: 0,
      hasError,
    };
    return { node, timeline };
  },

};

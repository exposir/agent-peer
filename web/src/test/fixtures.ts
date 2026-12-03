import type {
  Overview,
  Round,
  Turn,
  TopicDetail,
  TopicStatus,
  TopicSummary,
} from "../types";

export function makeTopic(
  name: string,
  status: TopicStatus,
  overrides: Partial<TopicSummary> = {},
): TopicSummary {
  return {
    name,
    status,
    agent: "codex",
    session: "session",
    cwd: "/work/repo",
    repoName: "repo",
    created: "2026-12-03 10:00:00 CST",
    updatedAt: "2026-12-03T10:00:00.000Z",
    turns: 1,
    parent: null,
    branches: [],
    merged: null,
    hasPlan: false,
    quotaFallbackCount: 0,
    metaMissing: false,
    deadlock:
      status === "deadlock" ? { pid: 100, lockAgeSec: 90 } : null,
    running:
      status === "running" || status === "stalled"
        ? {
            pid: 200,
            alive: true,
            elapsedSec: 120,
            timeoutSec: 1800,
            uses: [],
            lastLogAgeSec: status === "stalled" ? 400 : 5,
            stalled: status === "stalled",
            latestLogFile: "002-codex.log",
            sid: 200,
            token: "token",
            children: [],
          }
        : null,
    ...overrides,
  };
}

export function makeRound(file: string, round: number): Round {
  return {
    round,
    agent: "codex",
    logFile: file,
    logBytes: 1024,
    mtime: "2026-12-03T10:00:00.000Z",
    hasAnswer: true,
    hasError: false,
    hasQuotaFallback: false,
    quotaFile: null,
    errPreview: "",
  };
}

export function makeTurn(
  index: number,
  body: string,
  overrides: Partial<Turn> = {},
): Turn {
  return {
    index,
    timestamp: `2026-12-03 10:0${index}:00 CST`,
    who: index % 2 === 0 ? "codex" : "agy → codex",
    body,
    ...overrides,
  };
}

export function makeDetail(
  topic: TopicSummary,
  rounds: Round[] = [],
  overrides: Partial<TopicDetail> = {},
): TopicDetail {
  return {
    topic,
    task: null,
    plan: null,
    turns: [],
    rounds,
    ...overrides,
  };
}

export function makeOverview(topics: TopicSummary[]): Overview {
  return {
    generatedAt: "2026-12-03T10:00:00.000Z",
    peerHome: "/Users/expo/.peer",
    concurrency: { running: 1, limit: 10 },
    config: {
      codex_model: "group/deepseek-flash-max-1m#max",
      codex_fallback_model: "group/deepseek-flash-max-1m#max",
    },
    stats: {
      totalTopics: topics.length,
      running: topics.filter((topic) => topic.status === "running").length,
      stalled: topics.filter((topic) => topic.status === "stalled").length,
      deadlocks: topics.filter((topic) => topic.status === "deadlock").length,
      unmergedBranches: 0,
      quotaFallbacks: 0,
      byAgent: { codex: topics.length },
    },
    locks: [],
    scopes: [],
    topics,
  };
}

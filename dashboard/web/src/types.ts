// [INPUT]: 无运行时依赖，纯 TypeScript 类型声明模块
// [OUTPUT]: 定义 TopicSummary（含 worktreeState 物理探针状态、roundTimes 每轮 mtimeMs、inheritFrom/readonly/sandboxMode 与 boardSummary.convergeState/tasks/peerLinks）、BoardTaskBrief、BoardPeerLink、CanvasVisualMode、含 bootId 重启纪元的 Overview/OverviewPatch、TopicDetail、RawEvent、BoardTask、OrchestrationPayload（含 convergeState 三态与节点家族 effectiveStatus）等全量契约
// [POS]: dashboard/web/src 的前后端 JSON 数据协议类型真源，被全部组件、Hooks、Store 与纯函数库引用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

export type TopicStatus =
  | "deadlock"
  | "stalled"
  | "running"
  | "failed"
  | "merged"
  | "unmerged"
  | "idle";

export type FailureReason = "timeout" | "quota" | "interrupted" | "error";

export interface ProcessChild {
  pid: number;
  stat: string;
  etime: string | null;
  command: string;
}

export interface RunningRound {
  pid: number;
  alive: boolean;
  elapsedSec: number | null;
  timeoutSec: number | null;
  uses: string[];
  phase?: "queue_resources" | "starting" | "running" | "finalizing" | string | null;
  outputMode?: "stream" | "buffered" | string | null;
  inspectWarning?: string | null;
  lastLogAgeSec: number;
  stalled: boolean;
  latestLogFile: string | null;
  sid: number | null;
  token: string | null;
  children: ProcessChild[];
}

export type PeerState =
  | "waiting"
  | "needs_you"
  | "verified"
  | "merged"
  | "closed";

export interface BoardEntry {
  seq: number;
  time: string;
  from: string;
  topic: string;
  kind: string;
  replyTo?: number | null;
  taskId?: number | null;
  fullLen?: number | null;
  text: string;
}

export interface UsageStats {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  durationMs: number;
}

export interface BoardTask {
  id: number;
  parentId?: number | null;
  dependsOn?: number[];
  title: string;
  body: string;
  status: string;
  owner?: string | null;
  result: string;
  createdAt?: string | null;
  updatedAt?: string | null;
  verifyCmd?: string | null;
  verifyCwd?: string | null;
}

export interface BoardTaskBrief {
  id: number;
  parentId?: number | null;
  dependsOn?: number[];
  title: string;
  status: string;
  owner?: string | null;
}

export interface BoardPeerLink {
  fromTopic: string;
  toTopic: string;
  kind: string;
  count: number;
}

export type CanvasVisualMode = "dag" | "swimlane";

export interface TopicSummary {
  name: string;
  metaMissing: boolean;
  agent: string | null;
  model?: string | null;
  session: string | null;
  cwd: string | null;
  repoName: string | null;
  created: string | null;
  updatedAt: string | null;
  turns: number;
  roundTimes?: Array<{ round: number; mtimeMs: number }>;
  parent: string | null;
  branches: string[];
  merged: string | null;
  hasPlan: boolean;
  quotaFallbackCount: number;
  status: TopicStatus;
  failureReason?: FailureReason | null;
  lastRc?: number | null;
  deadlock: {
    pid: number | null;
    lockAgeSec: number;
    reason?: "owner-dead" | "pid-reused" | "no-owner-timeout" | string;
  } | null;
  running: RunningRound | null;
  latestEvent?: RawEvent | null;
  project?: string | null;
  worktreeBranch?: string | null;
  worktreePath?: string | null;
  worktreeState?: "pending" | "branch-only" | "orphaned" | "unknown" | null;
  inheritFrom?: string | null;
  readonly?: boolean;
  sandboxMode?: "worktree" | "readonly" | "shared" | null;
  peerState?: PeerState | null;
  goal?: string | null;
  summary?: string | null;
  displayTitle?: string | null;
  displaySummary?: string | null;
  summarySource?: "ai" | "heuristic" | null;
  summaryStale?: boolean;
  summaryModel?: string | null;
  summaryFingerprint?: string | null;
  usage?: UsageStats | null;
  closedAt?: string | null;
  mergedAt?: string | null;
  hasBoard?: boolean;
  boardSummary?: {
    posts: number;
    tasksTotal: number;
    tasksDone: number;
    converged: boolean;
    convergeState?: "converged" | "pending" | "none";
    tasks?: BoardTaskBrief[];
    peerLinks?: BoardPeerLink[];
  } | null;
}

export interface ResourceLock {
  resource: string;
  pid: number | null;
  alive: boolean;
  topic: string | null;
}

export interface ScopeState {
  scope: string;
  lastAgent: string | null;
  current: Record<string, string>;
  topics?: string[];
}

export interface Overview {
  generatedAt: string;
  revision?: number;
  bootId?: string;
  peerHome: string;
  concurrency: { running: number; limit: number };
  config: Record<string, string>;
  stats: {
    totalTopics: number;
    running: number;
    stalled: number;
    deadlocks: number;
    unmergedBranches: number;
    quotaFallbacks: number;
    byAgent: Record<string, number>;
    usage?: UsageStats | null;
  };
  locks: ResourceLock[];
  scopes: ScopeState[];
  topics: TopicSummary[];
}

export interface OverviewPatch {
  generatedAt: string;
  revision: number;
  baseRevision: number;
  bootId?: string;
  concurrency?: Overview["concurrency"];
  config?: Overview["config"];
  stats?: Overview["stats"];
  locks?: Overview["locks"];
  scopes?: Overview["scopes"];
  upserts: TopicSummary[];
  removed: string[];
}

export interface RawEvent {
  seq?: number | null;
  kind: string;
  title: string;
  detail?: string;
}

export interface RawPayload {
  topic: string;
  file: string;
  offset: number;
  bytes: number;
  truncated: boolean;
  events: RawEvent[];
  rawTail: string;
}

export interface PlanNode {
  node: string;
  task: string;
  agent: string;
  deps: string;
  rw: string;
  status: string;
}

export interface Plan {
  raw: string;
  nodes: PlanNode[];
  decisions: string[];
}

export interface Turn {
  index: number;
  timestamp: string;
  who: string;
  body: string;
}

export interface Round {
  round: number;
  agent: string;
  logFile: string;
  logBytes: number;
  mtime: string | null;
  hasAnswer: boolean;
  hasError: boolean;
  hasQuotaFallback: boolean;
  quotaFile: string | null;
  errPreview: string;
}

export interface TopicDetail {
  topic: TopicSummary;
  task: string | null;
  plan: Plan | null;
  turns: Turn[];
  rounds: Round[];
  boardEntries?: BoardEntry[];
  boardTasks?: BoardTask[];
}

export interface OpsResult {
  ok: boolean;
  exitCode?: number | null;
  output?: string;
  pid?: number;
  message?: string;
}

export interface ClearDeadlockResult extends OpsResult {
  topic: string;
  cleared: boolean;
  markerRemoved: boolean;
}

export type OrchestrationMode =
  | "discuss_async"
  | "discuss"
  | "spawn"
  | "fork"
  | "plan"
  | "solo";
export type OrchestrationStageKey =
  | "dispatch"
  | "execute"
  | "board"
  | "converge";
export type OrchestrationStageStatus =
  | "done"
  | "active"
  | "warning"
  | "error"
  | "idle";

export interface OrchestrationStage {
  key: OrchestrationStageKey;
  label: string;
  status: OrchestrationStageStatus;
  detail: string;
}

export interface OrchestrationNode {
  name: string;
  label: string;
  parent: string | null;
  role: "root" | "branch";
  agent: string | null;
  model: string | null;
  status: TopicStatus;
  effectiveStatus?: TopicStatus;
  peerState: PeerState | null;
  goal: string | null;
  task: string | null;
  summary: string | null;
  turns: number;
  durationMs: number;
  startAt: string | null;
  endAt: string | null;
  updatedAt: string | null;
  worktreeBranch: string | null;
  mergedAt: string | null;
  closedAt: string | null;
  quotaFallbackCount: number;
  isRunning: boolean;
  runningElapsedSec: number | null;
  usage: UsageStats | null;
  taskIds: number[];
  postCount: number;
  hasError: boolean;
}

export interface OrchestrationEdge {
  id: string;
  from: string;
  to: string;
  kind: "dispatch" | "board_post" | "board_task" | "converge" | "merge" | "plan_dep";
  label?: string;
  active?: boolean;
}

export interface TimelineSpan {
  id: string;
  topic: string;
  label: string;
  round: number;
  agent: string | null;
  model: string | null;
  startMs: number;
  endMs: number;
  durationMs: number;
  status: "running" | "done" | "error" | "fallback";
  tokens: number;
  costUsd: number;
  logFile: string | null;
  estimated: boolean;
}

export interface BoardEventTick {
  seq: number;
  timeMs: number;
  time: string;
  topic: string;
  author: string;
  kind: string;
  taskId: number | null;
  replyTo: number | null;
  preview: string;
}

export interface OrchestrationPayload {
  generatedAt: string;
  requestedTopic: string;
  rootTopic: string;
  mode: OrchestrationMode;
  goal: string | null;
  summaryText: string | null;
  stages: OrchestrationStage[];
  convergeState?: "converged" | "pending" | "none";
  metrics: {
    nodeCount: number;
    branchCount: number;
    runningCount: number;
    failedCount: number;
    mergedCount: number;
    peakConcurrency: number;
    wallDurationMs: number;
    medianBranchDurationMs: number;
    postsCount: number;
    tasksTotal: number;
    tasksDone: number;
    converged: boolean;
    convergeState?: "converged" | "pending" | "none";
    rootStatus?: TopicStatus | null;
    usage: UsageStats | null;
  };
  timeWindow: { startMs: number | null; endMs: number | null; durationMs: number };
  nodes: OrchestrationNode[];
  edges: OrchestrationEdge[];
  timeline: TimelineSpan[];
  boardTicks: BoardEventTick[];
  board: {
    source: "sqlite" | "mirror" | "none";
    head: number;
    counts: Record<string, number>;
    posts: BoardEntry[];
    tasks: BoardTask[];
  };
  plan: Plan | null;
  artifacts: Array<{ name: string; bytes: number; mtime: string | null }>;
}

export interface ClearDeadlocksResult extends OpsResult {
  cleared: string[];
  skipped: Array<{
    topic: string;
    code: string;
    message: string;
  }>;
}

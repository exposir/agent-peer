export type TopicStatus =
  | "deadlock"
  | "stalled"
  | "running"
  | "failed"
  | "merged"
  | "unmerged"
  | "idle";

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

export interface BoardTask {
  id: number;
  parentId?: number | null;
  title: string;
  body: string;
  status: string;
  owner?: string | null;
  result: string;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface TopicSummary {
  name: string;
  metaMissing: boolean;
  agent: string | null;
  session: string | null;
  cwd: string | null;
  repoName: string | null;
  created: string | null;
  updatedAt: string | null;
  turns: number;
  parent: string | null;
  branches: string[];
  merged: string | null;
  hasPlan: boolean;
  quotaFallbackCount: number;
  status: TopicStatus;
  deadlock: { pid: number | null; lockAgeSec: number } | null;
  running: RunningRound | null;
  project?: string | null;
  worktreeBranch?: string | null;
  worktreePath?: string | null;
  peerState?: PeerState | null;
  goal?: string | null;
  summary?: string | null;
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
}

export interface Overview {
  generatedAt: string;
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
  };
  locks: ResourceLock[];
  scopes: ScopeState[];
  topics: TopicSummary[];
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

export interface ClearDeadlocksResult extends OpsResult {
  cleared: string[];
  skipped: Array<{
    topic: string;
    code: string;
    message: string;
  }>;
}

// [INPUT]: 依赖标准库 context、time 与 pkg/peercore/ratelimit 的流控配置
// [OUTPUT]: 导出 Mode、TriggerKind、WorkerSpec、TaskItem、MailItem、BoardSnapshot、TurnOutcome、Event、Config、Result 与 Backend 接口契约
// [POS]: pkg/peercore/orchestrator 的领域类型与宿主适配器契约层，解耦事件驱动调度内核与具体存储/执行器
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package orchestrator

import (
	"context"
	"time"

	"github.com/exposir/agent-peer/pkg/peercore/ratelimit"
)

// Mode selects the multi-agent coordination topology.
type Mode string

const (
	// ModeSwarm runs peer workers without a Lead synthesis turn (0 Lead tokens).
	ModeSwarm Mode = "swarm"
	// ModeTeam pairs a Lead coordinator (urgent-only early wakeup + single-pass synthesis) with teammates.
	ModeTeam Mode = "team"
)

// TriggerKind explains why a worker turn was dispatched.
type TriggerKind string

const (
	TriggerTask          TriggerKind = "task"
	TriggerMail          TriggerKind = "mail"
	TriggerLeadSynthesis TriggerKind = "lead_synthesis"
)

// WorkerSpec describes one persistent worker slot participating in orchestration.
type WorkerSpec struct {
	ID       string
	Tag      string
	Role     string
	IsLead   bool
	MaxTurns int // overrides Config.MaxTurnsPerWorker when > 0
}

// TaskItem is the orchestrator's host-agnostic view of a DAG task.
type TaskItem struct {
	ID        int
	Title     string
	Body      string
	Status    string
	Owner     string
	DependsOn []int
	Assignee  string
}

// MailItem represents a peer-to-peer message or reply-to thread post.
type MailItem struct {
	Seq     int
	From    string
	To      string
	ReplyTo int
	Kind    string
	Body    string
	NoWake  bool
}

// BoardSnapshot captures the shared board state at a scheduling tick.
type BoardSnapshot struct {
	HeadSeq      int
	OpenTasks    int
	ClaimedTasks int
	DoneTasks    int
	FailedTasks  int
	Converged    bool
}

// TurnRequest passes full context for one worker invocation.
type TurnRequest struct {
	Worker    WorkerSpec
	Trigger   TriggerKind
	TurnIndex int
	MaxTurns  int
	Task      *TaskItem
	Mail      []MailItem
	Snapshot  BoardSnapshot
	PrevSeq   int
	Remaining time.Duration
}

// TurnOutcome reports the result of one worker execution.
type TurnOutcome struct {
	ExitCode    int
	RateLimited bool
	Output      string
	Err         error
	Duration    time.Duration
}

// Event captures a structured scheduling transition for telemetry or wave logs.
type Event struct {
	Time     time.Time
	Kind     string
	WorkerID string
	TaskID   int
	Trigger  TriggerKind
	Detail   string
	ExitCode int
	Duration time.Duration
}

// Config configures the event-driven orchestration engine.
type Config struct {
	Mode               Mode
	MaxTurnsPerWorker  int
	EnableMailWakeup   bool
	Deadline           time.Time
	MinRemaining       time.Duration
	PollInterval       time.Duration
	RateLimit          ratelimit.Config
	Now                func() time.Time
}

// Result summarizes one completed orchestration run.
type Result struct {
	Mode               Mode
	Converged          bool
	TurnsExecuted      int
	TaskDispatches     int
	MailWakeups        int
	LeadSyntheses      int
	RateLimitRetries   int
	UnsatisfiableFails int
	Events             []Event
}

// Backend bridges the pure orchestrator engine to a host's board storage and agent runner.
// Concurrency contract: ExecuteTurn is invoked concurrently across worker goroutines and
// must be goroutine-safe; all other methods are invoked serially on Engine.Run's loop goroutine.
type Backend interface {
	Snapshot(ctx context.Context) (BoardSnapshot, error)
	FailUnsatisfiable(ctx context.Context) (int, error)
	ClaimTask(ctx context.Context, worker WorkerSpec) (*TaskItem, bool, error)
	PopUnreadMail(ctx context.Context, worker WorkerSpec, sinceSeq int) ([]MailItem, int, error)
	ExecuteTurn(ctx context.Context, req TurnRequest) TurnOutcome
	OnTaskTurnFinished(ctx context.Context, worker WorkerSpec, task *TaskItem, outcome TurnOutcome, willRetry bool) error
	OnEvent(ev Event)
}

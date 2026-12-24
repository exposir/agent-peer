// [INPUT]: 依赖标准库 context、io 与 time
// [OUTPUT]: 定义 ExecOpts（超时、软超时重检回调 OnTimeoutCheck、锁标记与限流监视器）与 ExecResult 执行回执
// [POS]: internal/proc 的子进程监管参数与结果契约层
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package proc

import (
	"context"
	"io"
	"time"
)

// ExecOpts configures a timeout-guarded, orphan-reaped child process run.
type ExecOpts struct {
	Dir        string
	Env        []string
	Stdin      io.Reader
	Stdout     io.Writer
	Stderr     io.Writer
	Timeout    time.Duration
	LockDir   string // writes $LockDir/round (sid/token) for SIGKILL self-recovery
	RoundsDir string // $PEER_HOME/rounds for macOS marker FD
	Watcher   func(ctx context.Context, killFn func()) // optional quota stall watcher
	// OnTimeoutCheck, when non-nil, is invoked when Timeout (or a subsequent
	// short tracking timer) expires. Returning a positive duration resets the
	// timer to that shorter tracking interval instead of killing the process;
	// returning <= 0 proceeds with timeout termination.
	OnTimeoutCheck func(elapsed time.Duration, extensions int) time.Duration
}

// ExecResult reports command exit status and whether timeout/signal triggered.
type ExecResult struct {
	ExitCode   int
	TimedOut   bool
	Signaled   bool
	Extensions int
}

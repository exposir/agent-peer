// [INPUT]: 依赖标准库 bytes/context/errors/os/os/exec/syscall/time
// [OUTPUT]: 导出 ShellOpts、ShellResult 与 RunShell（Setpgid 进程组隔离、超时整组 SIGKILL 与 WaitDelay 防挂死）
// [POS]: pkg/peercore/procgroup 的通用进程组命令执行器，供 agent-peer 与 agent-ensemble 验收门禁复用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package procgroup

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"syscall"
	"time"
)

const defaultWaitDelay = 2 * time.Second

// ShellOpts configures process-group isolated shell execution.
type ShellOpts struct {
	ShellBin  string        // defaults to "bash"
	Login     bool          // uses "-lc" when true, "-c" otherwise
	CWD       string
	Env       []string      // optional explicit environment; inherits current env when nil
	Timeout   time.Duration // optional wall-clock timeout
	WaitDelay time.Duration // defaults to 2s
}

// ShellResult reports merged stdout/stderr, exit code, and timeout flag.
type ShellResult struct {
	Output   string
	ExitCode int
	TimedOut bool
}

// RunShell executes command inside its own process group (Setpgid=true).
// On timeout or context cancellation, the entire process group receives SIGKILL
// and WaitDelay bounds pipe draining so leaked grandchildren never stall callers.
func RunShell(ctx context.Context, command string, opts ShellOpts) (ShellResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	shellBin := opts.ShellBin
	if shellBin == "" {
		shellBin = "bash"
	}
	flag := "-c"
	if opts.Login {
		flag = "-lc"
	}
	if opts.Timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, opts.Timeout)
		defer cancel()
	}
	waitDelay := opts.WaitDelay
	if waitDelay <= 0 {
		waitDelay = defaultWaitDelay
	}

	cmd := exec.CommandContext(ctx, shellBin, flag, command)
	cmd.Dir = opts.CWD
	if opts.Env != nil {
		cmd.Env = opts.Env
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		if cmd.Process == nil || cmd.Process.Pid <= 0 {
			return nil
		}
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		_ = syscall.Kill(cmd.Process.Pid, syscall.SIGKILL)
		return nil
	}
	cmd.WaitDelay = waitDelay
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out

	err := cmd.Run()
	res := ShellResult{Output: out.String()}
	timedOut := errors.Is(ctx.Err(), context.DeadlineExceeded)
	if err == nil {
		return res, nil
	}
	if errors.Is(err, exec.ErrWaitDelay) {
		res.TimedOut = timedOut
		if timedOut {
			res.ExitCode = 124
			return res, nil
		}
		res.ExitCode = processExitCode(cmd.ProcessState)
		return res, nil
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		res.TimedOut = timedOut
		if timedOut {
			res.ExitCode = 124
			return res, nil
		}
		res.ExitCode = processExitCode(ee.ProcessState)
		return res, nil
	}
	if timedOut {
		res.TimedOut = true
		res.ExitCode = 124
		return res, nil
	}
	return res, err
}

func processExitCode(ps *os.ProcessState) int {
	if ps == nil {
		return 1
	}
	if ws, ok := ps.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
		return 128 + int(ws.Signal())
	}
	if code := ps.ExitCode(); code >= 0 {
		return code
	}
	return 1
}

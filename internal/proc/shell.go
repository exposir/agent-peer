// [INPUT]: 依赖标准库 bytes/context/errors/os/exec/syscall/time 与同包 VerifyEnv
// [OUTPUT]: 提供 RunShell（Setpgid 进程组隔离 + 超时整组 SIGKILL + WaitDelay）与 ShellResult 结果类型
// [POS]: internal/proc 的短命验证命令执行器，供 board verify_cmd 与 cmd verify/discuss 复用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package proc

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"syscall"
	"time"
)

// shellWaitDelay bounds how long Wait blocks on inherited stdout/stderr pipes
// after the process group is killed.
const shellWaitDelay = 2 * time.Second

// ShellResult reports merged stdout/stderr, exit code, and whether the timeout fired.
type ShellResult struct {
	Output   string
	ExitCode int
	TimedOut bool
}

// RunShell runs `bash -c` (or `-lc` when login is true) in cwd inside its own
// process group. On timeout or context cancellation the whole group receives
// SIGKILL and WaitDelay prevents Wait from hanging on inherited pipes.
// Non-nil error means the command could not be started or waited normally;
// non-zero exits and timeouts are reported in ShellResult.
func RunShell(ctx context.Context, cwd, command string, login bool, timeout time.Duration) (ShellResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	flag := "-c"
	if login {
		flag = "-lc"
	}
	if timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}
	cmd := exec.CommandContext(ctx, "bash", flag, command)
	cmd.Dir = cwd
	cmd.Env = VerifyEnv()
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		_ = syscall.Kill(cmd.Process.Pid, syscall.SIGKILL)
		return nil
	}
	cmd.WaitDelay = shellWaitDelay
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

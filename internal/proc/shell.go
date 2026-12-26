// [INPUT]: 依赖标准库 context/time、pkg/peercore/procgroup 与同包 VerifyEnv
// [OUTPUT]: 提供 RunShell（委托 pkg/peercore/procgroup 实现 Setpgid 进程组隔离、超时整组 SIGKILL 与 WaitDelay）与 ShellResult 结果类型
// [POS]: internal/proc 的短命验证命令执行器，供 board verify_cmd 与 cmd verify/discuss 复用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package proc

import (
	"context"
	"time"

	"github.com/exposir/agent-peer/pkg/peercore/procgroup"
)

// ShellResult reports merged stdout/stderr, exit code, and whether the timeout fired.
type ShellResult = procgroup.ShellResult

// RunShell runs `bash -c` (or `-lc` when login is true) in cwd inside its own
// process group using the shared peercore procgroup runner.
func RunShell(ctx context.Context, cwd, command string, login bool, timeout time.Duration) (ShellResult, error) {
	return procgroup.RunShell(ctx, command, procgroup.ShellOpts{
		ShellBin: "bash",
		Login:    login,
		CWD:      cwd,
		Env:      VerifyEnv(),
		Timeout:  timeout,
	})
}

// [INPUT]: 依赖 internal/proc 与同包 adapter.go 的 UUID 生成及纯文本落盘辅助
// [OUTPUT]: 提供 runQoder 适配器，注入最大输出 token、UUIDv4 会话标识、只读开关与文本响应提取
// [POS]: internal/adapter 的 Qoder CLI 专用适配实现，由 Dispatch 按 agent=qoder 路由调用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package adapter

import (
	"os"

	"github.com/exposir/agent-peer/internal/proc"
)

func runQoder(opts RunOpts, env []string, model string) (RunResult, error) {
	cleanSidecars(opts)
	maxTokens := os.Getenv("PEER_QODER_MAX_OUTPUT_TOKENS")
	if maxTokens == "" {
		maxTokens = "64000"
	}
	session := opts.Session
	var args []string
	if session == "" {
		session = uuidV4Lower()
		args = []string{"-p", opts.Prompt, "--session-id", session, "-w", opts.CWD, "--dangerously-skip-permissions", "--max-output-tokens", maxTokens}
	} else {
		args = []string{"-p", opts.Prompt, "-r", session, "-w", opts.CWD, "--dangerously-skip-permissions", "--max-output-tokens", maxTokens}
	}
	if model != "" {
		args = append(args, "-m", model)
	}
	if opts.Readonly {
		args = append(args, "--disallowed-tools", "Write", "--disallowed-tools", "Edit", "--disallowed-tools", "NotebookEdit")
	}

	qenv := unsetEnvVars(env, "QODER_AGENT_SDK_ENTRYPOINT")
	codeMode := os.Getenv("QODER_ENABLE_CODE_MODE")
	if codeMode == "" {
		codeMode = "1"
	}
	qenv = setEnvVar(qenv, "QODER_ENABLE_CODE_MODE", codeMode)

	res, err := runCommand(opts, qenv, "qodercli", args, nil)
	if err != nil {
		return makeRunResult(opts, session, res.ExitCode, res.TimedOut), err
	}
	raw, _ := os.ReadFile(opts.RawLog)
	writeText(opts.RawLog+".answer", proc.StripANSI(string(raw)))
	return makeRunResult(opts, session, res.ExitCode, res.TimedOut), nil
}

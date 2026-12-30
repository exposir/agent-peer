// [INPUT]: 依赖标准库 context/io 与 internal/store.Config
// [OUTPUT]: 定义 RunOpts（单轮 Agent 调用输入配置）与 RunResult（会话号、退出码、超时状态统一回执）
// [POS]: internal/adapter 的跨 Agent 调用数据契约层，供各 CLI 适配器与 internal/cmd 共享
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package adapter

import (
	"context"
	"io"

	"github.com/exposir/agent-peer/internal/store"
)

// RunOpts configures a single agent invocation.
type RunOpts struct {
	Ctx       context.Context
	Cfg       *store.Config
	Agent     string
	Session   string
	CWD       string
	Prompt    string
	RawLog    string // $dir/raw/NNN-agent.log
	LockDir   string
	Topic     string
	RootTopic string
	Tag       string
	Readonly           bool
	Offline            bool
	StripSecrets       bool
	Model              string
	AppendSystemPrompt string
	Stderr             io.Writer
}

// RunResult captures normalized adapter output.
type RunResult struct {
	Session    string
	Answer     string
	AnswerFile string
	ExitCode   int
	TimedOut   bool
	Usage      *store.UsageRecord
}

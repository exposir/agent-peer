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
	Readonly  bool
	Offline   bool
	Model     string
	Stderr    io.Writer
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

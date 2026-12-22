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

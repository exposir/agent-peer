package adapter

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/exposir/agent-peer/internal/store"
)

func writeFakeBin(t *testing.T, dir, name, body string) {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte("#!/usr/bin/env bash\n"+body+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
}

func TestAdaptersSmokeAndFallback(t *testing.T) {
	binDir := t.TempDir()
	workDir := t.TempDir()
	homeDir := t.TempDir()
	origPath := os.Getenv("PATH")
	t.Setenv("PATH", binDir+":"+origPath)
	t.Setenv("PEER_HOME", homeDir)
	t.Setenv("PI_SESSION_DIR", filepath.Join(homeDir, "pi-sessions"))

	// Fake claude
	writeFakeBin(t, binDir, "claude", `echo '{"type":"result","session_id":"cl-1","result":"hello claude"}'`)
	// Fake codex with quota fallback on primary model
	writeFakeBin(t, binDir, "codex", `
args="$*"
if [[ "$args" == *"primary-m"* ]]; then
  echo '{"type":"thread.started","thread_id":"cx-1"}'
  echo '{"type":"error","message":"HTTP 429 rate limit exceeded"}'
  exit 1
fi
echo '{"type":"thread.started","thread_id":"cx-1"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"hello codex fallback"}}'
echo '{"type":"turn.completed"}'
`)
	// Fake qodercli
	writeFakeBin(t, binDir, "qodercli", `printf '\033[32mhello qoder\033[0m\n'`)
	// Fake pi
	writeFakeBin(t, binDir, "pi", `
echo '{"type":"session","id":"pi-1"}'
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"hello pi"}]}}'
`)
	// Fake opencode
	writeFakeBin(t, binDir, "opencode", `
if [[ "$1" == "session" ]]; then exit 0; fi
echo '{"sessionID":"oc-1","type":"text","part":{"messageID":"m1","text":"hello opencode"}}'
`)
	// Fake dsh
	writeFakeBin(t, binDir, "dsh", `
echo '{"sessionId":"ds-1","type":"final","text":"hello dst"}'
`)

	cfg := store.LoadConfig()
	cfg.FallbackAbort = 1

	// 1. claude
	res, err := Run(RunOpts{Agent: "claude", CWD: workDir, Prompt: "hi", RawLog: filepath.Join(workDir, "claude.log"), Cfg: cfg})
	if err != nil || res.ExitCode != 0 || res.Session != "cl-1" || res.Answer != "hello claude" {
		t.Fatalf("claude failed: res=%+v err=%v", res, err)
	}

	// 2. codex with fallback chain
	t.Setenv("PEER_CODEX_FALLBACK_MODEL", "fallback-m")
	var stderr bytes.Buffer
	res, err = Run(RunOpts{Agent: "codex", Model: "primary-m#high", CWD: workDir, Prompt: "hi", RawLog: filepath.Join(workDir, "codex.log"), Cfg: cfg, Stderr: &stderr})
	if err != nil || res.ExitCode != 0 || res.Session != "cx-1" || res.Answer != "hello codex fallback" {
		t.Fatalf("codex fallback failed: res=%+v err=%v stderr=%s", res, err, stderr.String())
	}
	if !strings.Contains(stderr.String(), "自动切换兜底模型 fallback-m") {
		t.Fatalf("expected fallback log in stderr, got %q", stderr.String())
	}
	if _, err := os.Stat(filepath.Join(workDir, "codex.log.quota")); err != nil {
		t.Fatalf("expected .quota backup: %v", err)
	}

	// 3. qoder
	res, err = Run(RunOpts{Agent: "qoder", CWD: workDir, Prompt: "hi", RawLog: filepath.Join(workDir, "qoder.log"), Cfg: cfg})
	if err != nil || res.ExitCode != 0 || res.Session == "" || strings.TrimSpace(res.Answer) != "hello qoder" {
		t.Fatalf("qoder failed: res=%+v err=%v", res, err)
	}

	// 4. pi
	res, err = Run(RunOpts{Agent: "pi", CWD: workDir, Prompt: "hi", RawLog: filepath.Join(workDir, "pi.log"), Cfg: cfg})
	if err != nil || res.ExitCode != 0 || res.Session != "pi-1" || res.Answer != "hello pi" {
		t.Fatalf("pi failed: res=%+v err=%v", res, err)
	}

	// 5. opencode with readonly warning
	stderr.Reset()
	res, err = Run(RunOpts{Agent: "opencode", Readonly: true, CWD: workDir, Prompt: "hi", RawLog: filepath.Join(workDir, "oc.log"), Cfg: cfg, Stderr: &stderr})
	if err != nil || res.ExitCode != 0 || res.Session != "oc-1" || res.Answer != "hello opencode" {
		t.Fatalf("opencode failed: res=%+v err=%v", res, err)
	}
	if !strings.Contains(stderr.String(), "暂不支持原生只读沙箱") {
		t.Fatalf("expected opencode readonly warning, got %q", stderr.String())
	}

	// 6. dst with model#effort patch
	res, err = Run(RunOpts{Agent: "dst", Model: "openai:gpt-5#medium", CWD: workDir, Prompt: "hi", RawLog: filepath.Join(workDir, "dst.log"), Cfg: cfg})
	if err != nil || res.ExitCode != 0 || res.Session != "ds-1" || res.Answer != "hello dst" {
		t.Fatalf("dst failed: res=%+v err=%v", res, err)
	}

	// 无用量字段的旧输出必须保持 Usage=nil（向后兼容）
	if res.Usage != nil {
		t.Fatalf("dst without usage fields should keep Usage=nil, got %+v", res.Usage)
	}
}

func TestClaudeCodexUsageParsing(t *testing.T) {
	binDir := t.TempDir()
	workDir := t.TempDir()
	homeDir := t.TempDir()
	t.Setenv("PATH", binDir+":"+os.Getenv("PATH"))
	t.Setenv("PEER_HOME", homeDir)

	writeFakeBin(t, binDir, "claude", `
echo '{"type":"result","session_id":"cl-u1","result":"ok","total_cost_usd":0.0123,"duration_ms":1234,"usage":{"input_tokens":100,"output_tokens":50,"cache_read_input_tokens":20,"cache_creation_input_tokens":10},"modelUsage":{"claude-sonnet-4-5":{"inputTokens":100}}}'
`)
	writeFakeBin(t, binDir, "codex", `
args="$*"
if [[ "$args" == *"primary-m"* ]]; then
  echo '{"type":"thread.started","thread_id":"cx-u1"}'
  echo '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5,"cached_input_tokens":2,"cache_write_input_tokens":1}}'
  echo '{"type":"error","message":"HTTP 429 rate limit exceeded"}'
  exit 1
fi
echo '{"type":"thread.started","thread_id":"cx-u1"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"hello fallback"}}'
echo '{"type":"turn.completed","usage":{"input_tokens":20,"output_tokens":7,"cached_input_tokens":4,"cache_write_input_tokens":2}}'
`)

	cfg := store.LoadConfig()
	cfg.FallbackAbort = 1

	res, err := Run(RunOpts{Agent: "claude", Model: "fallback-m#high", CWD: workDir, Prompt: "hi", RawLog: filepath.Join(workDir, "claude.log"), Cfg: cfg})
	if err != nil || res.ExitCode != 0 {
		t.Fatalf("claude run failed: res=%+v err=%v", res, err)
	}
	u := res.Usage
	if u == nil {
		t.Fatal("claude usage missing")
	}
	if u.Model != "claude-sonnet-4-5" {
		t.Fatalf("claude Model = %q, want modelUsage first key", u.Model)
	}
	if u.InputTokens != 100 || u.OutputTokens != 50 || u.CacheReadTokens != 20 || u.CacheWriteTokens != 10 {
		t.Fatalf("claude token fields = %+v", u)
	}
	if u.CostUSD != 0.0123 || !u.CostCumulative || u.DurationMS != 1234 {
		t.Fatalf("claude cost/duration = %+v", u)
	}

	// graceful：无 modelUsage 时回退 opts.Model（去掉 #effort）
	writeFakeBin(t, binDir, "claude", `
echo '{"type":"result","session_id":"cl-u2","result":"ok","usage":{"input_tokens":7,"output_tokens":3}}'
`)
	res, err = Run(RunOpts{Agent: "claude", Model: "fallback-m#high", CWD: workDir, Prompt: "hi", RawLog: filepath.Join(workDir, "claude2.log"), Cfg: cfg})
	if err != nil || res.Usage == nil || res.Usage.Model != "fallback-m" {
		t.Fatalf("claude model fallback failed: res=%+v err=%v", res, err)
	}

	// codex 兜底链：两次尝试用量累加
	t.Setenv("PEER_CODEX_FALLBACK_MODEL", "fallback-m")
	var stderr bytes.Buffer
	res, err = Run(RunOpts{Agent: "codex", Model: "primary-m#high", CWD: workDir, Prompt: "hi", RawLog: filepath.Join(workDir, "codex.log"), Cfg: cfg, Stderr: &stderr})
	if err != nil || res.ExitCode != 0 || res.Answer != "hello fallback" {
		t.Fatalf("codex fallback failed: res=%+v err=%v stderr=%s", res, err, stderr.String())
	}
	cu := res.Usage
	if cu == nil {
		t.Fatal("codex usage missing after fallback")
	}
	if cu.InputTokens != 30 || cu.OutputTokens != 12 || cu.CacheReadTokens != 6 || cu.CacheWriteTokens != 3 {
		t.Fatalf("codex accumulated usage = %+v, want in=30 out=12 cacheRead=6 cacheWrite=3", cu)
	}
}

func TestCodexReadonlyArgsNoDeprecatedSandboxPermissions(t *testing.T) {
	binDir := t.TempDir()
	workDir := t.TempDir()
	homeDir := t.TempDir()
	t.Setenv("PATH", binDir+":"+os.Getenv("PATH"))
	t.Setenv("PEER_HOME", homeDir)

	argsLog := filepath.Join(workDir, "codex-ro-args.txt")
	writeFakeBin(t, binDir, "codex", `
printf '%s\n' "$@" > "`+argsLog+`"
echo '{"type":"thread.started","thread_id":"cx-ro1"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"ro ok"}}'
`)
	cfg := store.LoadConfig()
	res, err := Run(RunOpts{Agent: "codex", Readonly: true, CWD: workDir, Prompt: "check", RawLog: filepath.Join(workDir, "codex-ro.log"), Cfg: cfg})
	if err != nil || res.ExitCode != 0 {
		t.Fatalf("codex readonly run failed: res=%+v err=%v", res, err)
	}
	roArgsBytes, err := os.ReadFile(argsLog)
	if err != nil {
		t.Fatal(err)
	}
	roArgs := string(roArgsBytes)
	if !strings.Contains(roArgs, "read-only") || strings.Contains(roArgs, "sandbox_permissions") {
		t.Fatalf("unexpected codex readonly args:\n%s", roArgs)
	}
}

func TestCompatUsageOpencodeDstPi(t *testing.T) {
	binDir := t.TempDir()
	workDir := t.TempDir()
	homeDir := t.TempDir()
	t.Setenv("PATH", binDir+":"+os.Getenv("PATH"))
	t.Setenv("PEER_HOME", homeDir)
	t.Setenv("PI_SESSION_DIR", filepath.Join(homeDir, "pi-sessions"))

	writeFakeBin(t, binDir, "opencode", `
if [[ "$1" == "session" ]]; then exit 0; fi
echo '{"sessionID":"oc-u1","type":"text","part":{"messageID":"m1","text":"hello opencode"}}'
echo '{"sessionID":"oc-u1","type":"usage","tokens":{"inputTokens":12,"outputTokens":6,"cacheRead":3},"total_cost_usd":0.002}'
`)
	writeFakeBin(t, binDir, "dsh", `
echo '{"sessionId":"ds-u1","type":"final","text":"hello dst","usage":{"input_tokens":30,"output_tokens":10,"cost":0.03}}'
`)
	writeFakeBin(t, binDir, "pi", `
echo '{"type":"session","id":"pi-u1"}'
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"hello pi"}],"usage":{"input":40,"output":8}}}'
`)

	cfg := store.LoadConfig()

	res, err := Run(RunOpts{Agent: "opencode", CWD: workDir, Prompt: "hi", RawLog: filepath.Join(workDir, "oc.log"), Cfg: cfg})
	if err != nil || res.ExitCode != 0 {
		t.Fatalf("opencode failed: %+v %v", res, err)
	}
	if res.Usage == nil || res.Usage.InputTokens != 12 || res.Usage.OutputTokens != 6 || res.Usage.CacheReadTokens != 3 || res.Usage.CostUSD != 0.002 {
		t.Fatalf("opencode usage = %+v", res.Usage)
	}

	res, err = Run(RunOpts{Agent: "dst", CWD: workDir, Prompt: "hi", RawLog: filepath.Join(workDir, "dst.log"), Cfg: cfg})
	if err != nil || res.ExitCode != 0 {
		t.Fatalf("dst failed: %+v %v", res, err)
	}
	if res.Usage == nil || res.Usage.InputTokens != 30 || res.Usage.OutputTokens != 10 || res.Usage.CostUSD != 0.03 {
		t.Fatalf("dst usage = %+v", res.Usage)
	}

	res, err = Run(RunOpts{Agent: "pi", CWD: workDir, Prompt: "hi", RawLog: filepath.Join(workDir, "pi.log"), Cfg: cfg})
	if err != nil || res.ExitCode != 0 {
		t.Fatalf("pi failed: %+v %v", res, err)
	}
	if res.Usage == nil || res.Usage.InputTokens != 40 || res.Usage.OutputTokens != 8 {
		t.Fatalf("pi usage = %+v", res.Usage)
	}

	// opencode 无 tokens/usage 事件时保持 nil
	writeFakeBin(t, binDir, "opencode", `
if [[ "$1" == "session" ]]; then exit 0; fi
echo '{"sessionID":"oc-u2","type":"text","part":{"messageID":"m1","text":"no usage"}}'
`)
	res, err = Run(RunOpts{Agent: "opencode", CWD: workDir, Prompt: "hi", RawLog: filepath.Join(workDir, "oc2.log"), Cfg: cfg})
	if err != nil || res.Usage != nil {
		t.Fatalf("opencode without usage should yield nil, got %+v err=%v", res.Usage, err)
	}
}

func TestRunCommandTimeoutGraceTracksActiveOutputAndKillsStalled(t *testing.T) {
	binDir := t.TempDir()
	workDir := t.TempDir()
	lockDir := t.TempDir()
	t.Setenv("PATH", binDir+":"+os.Getenv("PATH"))
	t.Setenv("PEER_TIMEOUT_GRACE_SEC", "400ms")
	t.Setenv("PEER_TIMEOUT_MAX_EXT", "5")

	// Case 1: Active claude streams output every 200ms past the 1s soft timeout and completes at ~1.5s.
	writeFakeBin(t, binDir, "claude", `
echo '{"type":"system","subtype":"init","session_id":"sid-grace-ok"}'
sleep 0.3
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"step 1"}]}}'
sleep 0.3
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"step 2"}]}}'
sleep 0.3
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"step 3"}]}}'
sleep 0.3
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"step 4"}]}}'
sleep 0.25
echo '{"type":"result","subtype":"success","session_id":"sid-grace-ok","result":"grace completed cleanly"}'
`)
	cfg := store.LoadConfig()
	cfg.TimeoutSec = 1
	var stderr bytes.Buffer
	res, err := Run(RunOpts{
		Agent:   "claude",
		CWD:     workDir,
		Prompt:  "long active work",
		RawLog:  filepath.Join(workDir, "001-claude.log"),
		LockDir: lockDir,
		Cfg:     cfg,
		Stderr:  &stderr,
	})
	if err != nil || res.TimedOut || res.ExitCode != 0 {
		t.Fatalf("expected active claude to finish under short-timer grace tracking, got res=%+v err=%v stderr=%s", res, err, stderr.String())
	}
	if res.Answer != "grace completed cleanly" {
		t.Fatalf("unexpected answer: %q", res.Answer)
	}
	if !strings.Contains(stderr.String(), "短定时器继续追踪") {
		t.Fatalf("expected short-timer tracking stderr notice, got %q", stderr.String())
	}
	phaseData, _ := os.ReadFile(filepath.Join(lockDir, "phase"))
	if !strings.Contains(string(phaseData), "phase=timeout_tracking") {
		t.Fatalf("expected lock phase=timeout_tracking, got %q", string(phaseData))
	}

	// Case 2: Hung claude stops writing output -> short timer confirms no progress and terminates as TimedOut.
	writeFakeBin(t, binDir, "claude", `
echo '{"type":"system","subtype":"init","session_id":"sid-grace-hung"}'
sleep 10
`)
	stderr.Reset()
	resHung, err := Run(RunOpts{
		Agent:   "claude",
		CWD:     workDir,
		Prompt:  "hung work",
		RawLog:  filepath.Join(workDir, "002-claude.log"),
		LockDir: lockDir,
		Cfg:     cfg,
		Stderr:  &stderr,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !resHung.TimedOut || resHung.ExitCode != 124 {
		t.Fatalf("expected hung claude to terminate as timeout, got res=%+v", resHung)
	}
}

func TestRunClaudeAppendSystemPromptAndEnsembleDedup(t *testing.T) {
	binDir := t.TempDir()
	workDir := t.TempDir()
	homeDir := t.TempDir()
	argsLog := filepath.Join(workDir, "claude-args.txt")
	origPath := os.Getenv("PATH")
	t.Setenv("PATH", binDir+":"+origPath)
	t.Setenv("PEER_HOME", homeDir)
	t.Setenv("ARGS_LOG", argsLog)
	t.Setenv("ENSEMBLE_DELEGATE_MODE", "")
	t.Setenv("ENSEMBLE_WORKER_SYSTEM_PROMPT", "")

	writeFakeBin(t, binDir, "claude", `
printf '%s\n' "$@" > "$ARGS_LOG"
echo '{"type":"result","session_id":"cl-sys-1","result":"ok"}'
`)
	cfg := store.LoadConfig()

	// 1. Standalone peer discuss injects --append-system-prompt when set.
	res, err := Run(RunOpts{
		Agent:              "claude",
		CWD:                workDir,
		Prompt:             "investigate",
		AppendSystemPrompt: "standalone peer autonomy",
		RawLog:             filepath.Join(workDir, "001.log"),
		Cfg:                cfg,
	})
	if err != nil || res.ExitCode != 0 {
		t.Fatalf("standalone claude failed: res=%+v err=%v", res, err)
	}
	rawArgs, _ := os.ReadFile(argsLog)
	if !strings.Contains(string(rawArgs), "--append-system-prompt\nstandalone peer autonomy\n") {
		t.Fatalf("expected --append-system-prompt forwarded to claude, got:\n%s", string(rawArgs))
	}

	// 2. When launched inside agent-ensemble (which already manages system prompt via guard shim),
	// peer must NOT double-inject --append-system-prompt.
	t.Setenv("ENSEMBLE_WORKER_SYSTEM_PROMPT", "ensemble worker prompt")
	res2, err := Run(RunOpts{
		Agent:              "claude",
		CWD:                workDir,
		Prompt:             "investigate",
		AppendSystemPrompt: "standalone peer autonomy",
		RawLog:             filepath.Join(workDir, "002.log"),
		Cfg:                cfg,
	})
	if err != nil || res2.ExitCode != 0 {
		t.Fatalf("ensemble-wrapped claude failed: res=%+v err=%v", res2, err)
	}
	rawArgs2, _ := os.ReadFile(argsLog)
	if strings.Contains(string(rawArgs2), "--append-system-prompt") {
		t.Fatalf("must skip --append-system-prompt when ENSEMBLE_WORKER_SYSTEM_PROMPT is active, got:\n%s", string(rawArgs2))
	}
}

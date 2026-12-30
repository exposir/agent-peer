package adapter

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/exposir/agent-peer/internal/store"
)

func setupAgyRun(t *testing.T, body string) (cfg *store.Config, workDir, binDir, argsLog string) {
	t.Helper()
	binDir = t.TempDir()
	workDir = t.TempDir()
	homeDir := t.TempDir()
	argsLog = filepath.Join(workDir, "agy-args.txt")
	t.Setenv("PATH", binDir+":"+os.Getenv("PATH"))
	t.Setenv("PEER_HOME", homeDir)
	t.Setenv("PEER_AGY_MODEL", "")
	t.Setenv("ENSEMBLE_DELEGATE_MODE", "")
	t.Setenv("ENSEMBLE_WORKER_SYSTEM_PROMPT", "")
	t.Setenv("ARGS_LOG", argsLog)
	writeFakeBin(t, binDir, "agy", `printf '%s\0' "$@" > "$ARGS_LOG"`+"\n"+body)
	return store.LoadConfig(), workDir, binDir, argsLog
}

func readAgyArgs(t *testing.T, path string) []string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	s := strings.TrimRight(string(b), "\x00")
	if s == "" {
		return nil
	}
	return strings.Split(s, "\x00")
}

func hasAgyArg(args []string, flag string) bool {
	for _, a := range args {
		if a == flag {
			return true
		}
	}
	return false
}

func hasAgyArgPair(args []string, flag, val string) bool {
	for i := 0; i+1 < len(args); i++ {
		if args[i] == flag && args[i+1] == val {
			return true
		}
	}
	return false
}

func TestRunAgyFirstTurnStepUsageAndArgs(t *testing.T) {
	cfg, workDir, _, argsLog := setupAgyRun(t, `
printf '%s\n' '{"event":"init","conversation_id":"agy-sess-1","init":{"model":"gemini-4-neon-high"}}'
printf '%s\n' '{"event":"step_update","step_update":{"conversation_id":"agy-sess-1","step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"hi","duration_seconds":2.0,"usage":{"input_tokens":100,"output_tokens":20,"thinking_tokens":5,"cache_read_tokens":30,"total_tokens":120}}}'
printf '%s\n' '{"event":"step_update","step_update":{"conversation_id":"agy-sess-1","step_index":2,"state":"RUNNING","usage":{"input_tokens":999,"output_tokens":999,"cache_read_tokens":999}}}'
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-sess-1","status":"SUCCESS","response":"hello agy\n","duration_seconds":9.5,"num_turns":1,"usage":{"input_tokens":8888,"output_tokens":777,"cache_read_tokens":666,"total_tokens":9665}}}'
`)

	res, err := Run(RunOpts{
		Agent:  "agy",
		Model:  "gemini-4-neon-high",
		CWD:    workDir,
		Prompt: "hi",
		RawLog: filepath.Join(workDir, "001-agy.log"),
		Cfg:    cfg,
	})
	if err != nil || res.ExitCode != 0 || res.Session != "agy-sess-1" || res.Answer != "hello agy" {
		t.Fatalf("agy first turn failed: res=%+v err=%v", res, err)
	}
	args := readAgyArgs(t, argsLog)
	if !hasAgyArgPair(args, "--output-format", "stream-json") ||
		!hasAgyArg(args, "--dangerously-skip-permissions") ||
		!hasAgyArg(args, "--disable-slash-commands") {
		t.Fatalf("unexpected agy base args: %v", args)
	}
	if !hasAgyArgPair(args, "--model", "gemini-4-neon-high") {
		t.Fatalf("expected --model gemini-4-neon-high, got %v", args)
	}
	if hasAgyArg(args, "--effort") {
		t.Fatalf("model without #effort must not pass --effort, got %v", args)
	}
	if hasAgyArg(args, "-r") {
		t.Fatalf("first turn must not pass -r, got %v", args)
	}
	if len(args) < 1 || args[len(args)-1] != "-p=hi" {
		t.Fatalf("expected trailing -p=hi, got %v", args)
	}
	u := res.Usage
	if u == nil || u.InputTokens != 100 || u.OutputTokens != 20 || u.CacheReadTokens != 30 ||
		u.DurationMS != 2000 || u.Model != "gemini-4-neon-high" {
		t.Fatalf("expected step_update usage only, got %+v", u)
	}
}

func TestRunAgyResumeIncrementAndNoStepUsageGuard(t *testing.T) {
	cfg, workDir, binDir, argsLog := setupAgyRun(t, `
printf '%s\n' '{"event":"init","conversation_id":"agy-sess-2","init":{"model":"gemini-4-neon-high"}}'
printf '%s\n' '{"event":"step_update","step_update":{"conversation_id":"agy-sess-2","step_index":1,"state":"DONE","duration_seconds":5.53,"usage":{"input_tokens":2560,"output_tokens":51,"thinking_tokens":48,"cache_read_tokens":20163,"total_tokens":2611}}}'
printf '%s\n' '{"event":"step_update","step_update":{"conversation_id":"agy-sess-2","step_index":2,"state":"DONE","duration_seconds":1.25,"usage":{"input_tokens":100,"output_tokens":10,"cache_read_tokens":50,"total_tokens":110}}}'
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-sess-2","status":"SUCCESS","response":"turn2\n","duration_seconds":17.69,"num_turns":2,"usage":{"input_tokens":24926,"output_tokens":189,"thinking_tokens":183,"cache_read_tokens":20163,"total_tokens":25115}}}'
`)

	res, err := Run(RunOpts{
		Agent:   "agy",
		Session: "agy-sess-2",
		Model:   "gemini-4-neon-high",
		CWD:     workDir,
		Prompt:  "again",
		RawLog:  filepath.Join(workDir, "002-agy.log"),
		Cfg:     cfg,
	})
	if err != nil || res.ExitCode != 0 || res.Session != "agy-sess-2" || res.Answer != "turn2" {
		t.Fatalf("agy resume failed: res=%+v err=%v", res, err)
	}
	args := readAgyArgs(t, argsLog)
	if !hasAgyArgPair(args, "-r", "agy-sess-2") {
		t.Fatalf("expected -r agy-sess-2, got %v", args)
	}
	u := res.Usage
	if u == nil || u.InputTokens != 2660 || u.OutputTokens != 61 || u.CacheReadTokens != 20213 ||
		u.DurationMS != 6780 || u.Model != "gemini-4-neon-high" {
		t.Fatalf("resume must sum DONE step updates instead of cumulative result.usage, got %+v", u)
	}

	// 续跑且流里没有 step_update.usage 时不得回退 result.usage（整会话累计值）
	writeFakeBin(t, binDir, "agy", `printf '%s\0' "$@" > "$ARGS_LOG"`+"\n"+`
printf '%s\n' '{"event":"init","conversation_id":"agy-sess-3"}'
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-sess-3","status":"SUCCESS","response":"ok","usage":{"input_tokens":500,"output_tokens":100,"cache_read_tokens":10}}}'
`)
	res2, err := Run(RunOpts{
		Agent:   "agy",
		Session: "agy-sess-3",
		CWD:     workDir,
		Prompt:  "again",
		RawLog:  filepath.Join(workDir, "003-agy.log"),
		Cfg:     cfg,
	})
	if err != nil || res2.ExitCode != 0 || res2.Usage != nil {
		t.Fatalf("resume without step usage must keep Usage=nil, got res=%+v err=%v", res2, err)
	}
}

func TestRunAgyFirstTurnResultUsageFallbackAndModelFallback(t *testing.T) {
	cfg, workDir, binDir, _ := setupAgyRun(t, `
printf '%s\n' '{"event":"init","conversation_id":"agy-sess-4","init":{"model":"gemini-4-neon-high"}}'
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-sess-4","status":"SUCCESS","response":"fallback\n","duration_seconds":1.5,"usage":{"input_tokens":123,"output_tokens":45,"cache_read_tokens":6,"total_tokens":168}}}'
`)

	res, err := Run(RunOpts{
		Agent:  "agy",
		Model:  "gemini-4-neon-high",
		CWD:    workDir,
		Prompt: "hi",
		RawLog: filepath.Join(workDir, "004-agy.log"),
		Cfg:    cfg,
	})
	if err != nil || res.ExitCode != 0 || res.Session != "agy-sess-4" || res.Answer != "fallback" {
		t.Fatalf("agy result fallback failed: res=%+v err=%v", res, err)
	}
	u := res.Usage
	if u == nil || u.InputTokens != 123 || u.OutputTokens != 45 || u.CacheReadTokens != 6 ||
		u.DurationMS != 1500 || u.Model != "gemini-4-neon-high" {
		t.Fatalf("expected first-turn result.usage fallback, got %+v", u)
	}

	writeFakeBin(t, binDir, "agy", `printf '%s\0' "$@" > "$ARGS_LOG"`+"\n"+`
printf '%s\n' '{"event":"init","conversation_id":"agy-sess-5"}'
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-sess-5","status":"SUCCESS","response":"ok","usage":{"input_tokens":7,"output_tokens":3}}}'
`)
	res2, err := Run(RunOpts{
		Agent:  "agy",
		Model:  "gemini-4-neon-high",
		CWD:    workDir,
		Prompt: "hi",
		RawLog: filepath.Join(workDir, "005-agy.log"),
		Cfg:    cfg,
	})
	if err != nil || res2.Usage == nil || res2.Usage.Model != "gemini-4-neon-high" ||
		res2.Usage.InputTokens != 7 || res2.Usage.OutputTokens != 3 {
		t.Fatalf("expected model fallback to opts.Model, got res=%+v err=%v", res2, err)
	}
}

func TestRunAgyEffortSplitAndAppendSystemPrompt(t *testing.T) {
	cfg, workDir, _, argsLog := setupAgyRun(t, `
printf '%s\n' '{"event":"init","conversation_id":"agy-sess-6"}'
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-sess-6","status":"SUCCESS","response":"ok"}}'
`)

	res, err := Run(RunOpts{
		Agent:              "agy",
		Model:              "gemini-4-neon-high#high",
		Prompt:             "task body",
		AppendSystemPrompt: "system rule",
		CWD:                workDir,
		RawLog:             filepath.Join(workDir, "006-agy.log"),
		Cfg:                cfg,
	})
	if err != nil || res.ExitCode != 0 {
		t.Fatalf("agy effort/system prompt run failed: res=%+v err=%v", res, err)
	}
	args := readAgyArgs(t, argsLog)
	if !hasAgyArgPair(args, "--model", "gemini-4-neon-high") || !hasAgyArgPair(args, "--effort", "high") {
		t.Fatalf("expected --model split and --effort high, got %v", args)
	}
	wantPrompt := "system rule\n\n---\n\ntask body"
	if len(args) < 1 || args[len(args)-1] != "-p="+wantPrompt {
		t.Fatalf("expected prepended system prompt in -p=, got %v", args)
	}

	t.Setenv("ENSEMBLE_WORKER_SYSTEM_PROMPT", "ensemble worker prompt")
	res2, err := Run(RunOpts{
		Agent:              "agy",
		Prompt:             "task body",
		AppendSystemPrompt: "system rule",
		CWD:                workDir,
		RawLog:             filepath.Join(workDir, "007-agy.log"),
		Cfg:                cfg,
	})
	if err != nil || res2.ExitCode != 0 {
		t.Fatalf("agy ensemble-wrapped run failed: res=%+v err=%v", res2, err)
	}
	args2 := readAgyArgs(t, argsLog)
	if len(args2) < 1 || args2[len(args2)-1] != "-p=task body" {
		t.Fatalf("must skip prepended system prompt when ENSEMBLE_WORKER_SYSTEM_PROMPT is active, got %v", args2)
	}
	if hasAgyArg(args2, "--model") || hasAgyArg(args2, "--effort") {
		t.Fatalf("unexpected model/effort flags without model: %v", args2)
	}
}

func TestRunAgyReadonlyWarningAndNoBlockingFlags(t *testing.T) {
	cfg, workDir, _, argsLog := setupAgyRun(t, `
printf '%s\n' '{"event":"init","conversation_id":"agy-sess-7"}'
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-sess-7","status":"SUCCESS","response":"ok"}}'
`)
	var stderr bytes.Buffer
	res, err := Run(RunOpts{
		Agent:    "agy",
		Readonly: true,
		Prompt:   "inspect",
		CWD:      workDir,
		RawLog:   filepath.Join(workDir, "008-agy.log"),
		Cfg:      cfg,
		Stderr:   &stderr,
	})
	if err != nil || res.ExitCode != 0 {
		t.Fatalf("agy readonly run failed: res=%+v err=%v", res, err)
	}
	if !strings.Contains(stderr.String(), "暂不支持原生只读沙箱") {
		t.Fatalf("expected readonly warning, got %q", stderr.String())
	}
	args := readAgyArgs(t, argsLog)
	if hasAgyArg(args, "--mode") || hasAgyArg(args, "--sandbox") {
		t.Fatalf("readonly must not block run_command via --mode/--sandbox, got %v", args)
	}
	if !hasAgyArg(args, "--dangerously-skip-permissions") {
		t.Fatalf("expected headless permission flag preserved, got %v", args)
	}
	foundReadonlyPrompt := false
	for _, arg := range args {
		if strings.HasPrefix(arg, "-p=") && strings.Contains(arg, "[PEER READONLY]") {
			foundReadonlyPrompt = true
			break
		}
	}
	if !foundReadonlyPrompt {
		t.Fatalf("expected [PEER READONLY] guardrail prepended to prompt, got %v", args)
	}
}

func TestRunAgySessionMismatchAndFailureModes(t *testing.T) {
	cfg, workDir, binDir, _ := setupAgyRun(t, `
printf '%s\n' '{"event":"init","conversation_id":"other-sess"}'
printf '%s\n' '{"event":"result","result":{"conversation_id":"other-sess","status":"SUCCESS","response":"ok"}}'
`)
	res, err := Run(RunOpts{
		Agent:   "agy",
		Session: "want-sess",
		Prompt:  "hi",
		CWD:     workDir,
		RawLog:  filepath.Join(workDir, "009-agy.log"),
		Cfg:     cfg,
	})
	if err != nil || res.ExitCode != 1 || res.Session != "want-sess" {
		t.Fatalf("session mismatch should fail with rc=1 and keep session, got res=%+v err=%v", res, err)
	}
	errData, _ := os.ReadFile(filepath.Join(workDir, "009-agy.log.err"))
	if !strings.Contains(string(errData), "没有接上会话 want-sess（返回的是 other-sess）") {
		t.Fatalf("expected session mismatch error, got %q", string(errData))
	}

	writeFakeBin(t, binDir, "agy", `
printf '%s\n' '{"event":"init","conversation_id":"agy-sess-8"}'
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-sess-8","status":"FAILED","response":"quota exhausted"}}'
`)
	res, err = Run(RunOpts{
		Agent:  "agy",
		Prompt: "hi",
		CWD:    workDir,
		RawLog: filepath.Join(workDir, "010-agy.log"),
		Cfg:    cfg,
	})
	if err != nil || res.ExitCode != 1 || res.Answer != "" {
		t.Fatalf("non-SUCCESS status should fail without answer, got res=%+v err=%v", res, err)
	}
	errData, _ = os.ReadFile(filepath.Join(workDir, "010-agy.log.err"))
	if !strings.Contains(string(errData), "quota exhausted") {
		t.Fatalf("expected failure message in .err, got %q", string(errData))
	}

	writeFakeBin(t, binDir, "agy", `
printf '%s\n' '{"event":"init","conversation_id":"agy-sess-9"}'
printf '%s\n' '{"event":"step_update","error":"network down"}'
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-sess-9","status":"SUCCESS","response":"ok"}}'
`)
	res, err = Run(RunOpts{
		Agent:  "agy",
		Prompt: "hi",
		CWD:    workDir,
		RawLog: filepath.Join(workDir, "011-agy.log"),
		Cfg:    cfg,
	})
	if err != nil || res.ExitCode != 1 {
		t.Fatalf("top-level error field should fail, got res=%+v err=%v", res, err)
	}
	errData, _ = os.ReadFile(filepath.Join(workDir, "011-agy.log.err"))
	if !strings.Contains(string(errData), "network down") {
		t.Fatalf("expected error field text in .err, got %q", string(errData))
	}

	writeFakeBin(t, binDir, "agy", `
printf '%s\n' '{"event":"init","conversation_id":"agy-sess-10"}'
`)
	res, err = Run(RunOpts{
		Agent:  "agy",
		Prompt: "hi",
		CWD:    workDir,
		RawLog: filepath.Join(workDir, "012-agy.log"),
		Cfg:    cfg,
	})
	if err != nil || res.ExitCode != 1 {
		t.Fatalf("missing result line should fail, got res=%+v err=%v", res, err)
	}
	errData, _ = os.ReadFile(filepath.Join(workDir, "012-agy.log.err"))
	if !strings.Contains(string(errData), "缺少 result") {
		t.Fatalf("expected missing-result error in .err, got %q", string(errData))
	}
}

func TestAgyNormalizeAndOutputMode(t *testing.T) {
	for _, raw := range []string{"agy", "antigravity", "agy-cli"} {
		got, err := store.NormalizeAgent(raw)
		if err != nil || got != "agy" {
			t.Fatalf("NormalizeAgent(%q) = (%q, %v), want agy", raw, got, err)
		}
	}
	if store.AgentCLI("agy") != "agy" {
		t.Fatalf("AgentCLI(agy) = %q", store.AgentCLI("agy"))
	}
	if OutputMode("agy") != "stream" {
		t.Fatalf("OutputMode(agy) = %q, want stream", OutputMode("agy"))
	}

	cfg, workDir, _, _ := setupAgyRun(t, `
printf '%s\n' '{"event":"init","conversation_id":"agy-alias"}'
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-alias","status":"SUCCESS","response":"alias ok"}}'
`)
	res, err := Run(RunOpts{
		Agent:  "antigravity",
		Prompt: "hi",
		CWD:    workDir,
		RawLog: filepath.Join(workDir, "013-agy.log"),
		Cfg:    cfg,
	})
	if err != nil || res.ExitCode != 0 || res.Session != "agy-alias" || res.Answer != "alias ok" {
		t.Fatalf("antigravity alias dispatch failed: res=%+v err=%v", res, err)
	}
}

func TestEnsureAgyTokenStorageEnv(t *testing.T) {
	tmpHome := t.TempDir()
	base := []string{"HOME=" + tmpHome, "PATH=/usr/bin"}
	if got := ensureAgyTokenStorageEnv(base); len(got) != len(base) {
		t.Fatalf("must not inject when token file is absent, got %v", got)
	}
	tokDir := filepath.Join(tmpHome, ".gemini", "antigravity-cli")
	if err := os.MkdirAll(tokDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tokDir, "antigravity-oauth-token"), []byte("tok"), 0o600); err != nil {
		t.Fatal(err)
	}
	got := ensureAgyTokenStorageEnv(base)
	found := false
	for _, kv := range got {
		if kv == "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1" {
			found = true
		}
	}
	if !found {
		t.Fatalf("expected AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 when token file exists, got %v", got)
	}
	explicit := append(append([]string{}, base...), "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=0")
	got2 := ensureAgyTokenStorageEnv(explicit)
	if len(got2) != len(explicit) {
		t.Fatalf("must respect explicit AGY_CLI_FORCE_FILE_TOKEN_STORAGE, got %v", got2)
	}
}

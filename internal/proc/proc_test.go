package proc

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestQuotaLineFiltering(t *testing.T) {
	dir := t.TempDir()
	raw := filepath.Join(dir, "001-codex.log")
	content := strings.Join([]string{
		`{"type":"tool_use","input":"rate limit 429"}`,
		`{"type":"command_execution","output":"quota exceeded"}`,
		`please check quota limit`,
		`normal log line`,
		`HTTP 429 Too Many Requests`,
	}, "\n") + "\n"
	if err := os.WriteFile(raw, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	got := QuotaLine(raw, "please check quota limit\n")
	if got != "HTTP 429 Too Many Requests" {
		t.Fatalf("unexpected QuotaLine: %q", got)
	}

	// Only tool events and prompt echo -> empty
	raw2 := filepath.Join(dir, "002-codex.log")
	content2 := strings.Join([]string{
		`{"type":"agent_message","text":"rate limit 429"}`,
		`check quota exceeded`,
	}, "\n") + "\n"
	if err := os.WriteFile(raw2, []byte(content2), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := QuotaLine(raw2, "check quota exceeded"); got != "" {
		t.Fatalf("expected empty QuotaLine, got %q", got)
	}

	// Multi-MB log: only the bounded tail is scanned; an old quota line far
	// before the tail window must not be reported, while a tail hit is found.
	raw3 := filepath.Join(dir, "003-codex.log")
	var sb strings.Builder
	sb.WriteString("HTTP 429 quota exhausted near head\n")
	sb.WriteString(strings.Repeat("filler output line with no error\n", 200000))
	sb.WriteString("HTTP 429 Too Many Requests near tail\n")
	if err := os.WriteFile(raw3, []byte(sb.String()), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := QuotaLine(raw3, "prompt"); got != "HTTP 429 Too Many Requests near tail" {
		t.Fatalf("bounded tail QuotaLine got %q", got)
	}
	raw4 := filepath.Join(dir, "004-codex.log")
	if err := os.WriteFile(raw4, []byte(sb.String()[:len(sb.String())-len("HTTP 429 Too Many Requests near tail\n")]), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := QuotaLine(raw4, "prompt"); got != "" {
		t.Fatalf("stale head quota line should be outside tail window, got %q", got)
	}
}

func TestReadTailBoundsAndHelpers(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "big.log")
	content := strings.Repeat("a", 100) + "\n" + strings.Repeat("b", 200000) + "\nTAIL_END\n"
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	b, err := ReadTail(p, 1024)
	if err != nil {
		t.Fatal(err)
	}
	if len(b) != 1024 {
		t.Fatalf("ReadTail len=%d want 1024", len(b))
	}
	if !strings.HasSuffix(string(b), "TAIL_END\n") {
		t.Fatalf("tail missing marker: %q", string(b[len(b)-32:]))
	}
	trimmed := DropPartialFirstLine(b)
	if string(trimmed) != "TAIL_END\n" {
		t.Fatalf("DropPartialFirstLine on mid-line tail = %q, want TAIL_END\\n", string(trimmed))
	}
	if got := DropPartialFirstLine([]byte("no newline")); got != nil {
		t.Fatalf("DropPartialFirstLine without newline = %q", got)
	}
	if got := DropPartialFirstLine([]byte("head\nrest")); string(got) != "rest" {
		t.Fatalf("DropPartialFirstLine = %q", got)
	}
	if _, err := ReadTail(filepath.Join(dir, "missing"), 1024); err == nil {
		t.Fatal("expected error for missing file")
	}
	if _, err := ReadTail(dir, 1024); err == nil {
		t.Fatal("expected error for directory")
	}
}

func TestRunShellReapsProcessGroupOnTimeout(t *testing.T) {
	dir := t.TempDir()
	pidFile := filepath.Join(dir, "child.pid")
	start := time.Now()
	res, err := RunShell(context.Background(), dir,
		fmt.Sprintf("echo started; sleep 30 & echo $! > %q; sleep 30", pidFile), false, 400*time.Millisecond)
	if err != nil {
		t.Fatalf("RunShell err: %v", err)
	}
	if !res.TimedOut || res.ExitCode != 124 {
		t.Fatalf("expected timeout rc=124, got %+v", res)
	}
	if !strings.Contains(res.Output, "started") {
		t.Fatalf("output missing pre-timeout stdout: %q", res.Output)
	}
	if elapsed := time.Since(start); elapsed > 5*time.Second {
		t.Fatalf("RunShell timeout hung for %s", elapsed)
	}
	b, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatalf("missing child.pid: %v", err)
	}
	cpid, _ := strconv.Atoi(strings.TrimSpace(string(b)))
	deadline := time.Now().Add(2 * time.Second)
	for pidAlive(cpid) && time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
	}
	if pidAlive(cpid) {
		_ = syscall.Kill(cpid, syscall.SIGKILL)
		t.Fatalf("background child %d survived process-group timeout", cpid)
	}

	// Non-zero exits report their code without error; output merges stdout/stderr.
	res2, err := RunShell(context.Background(), dir, "echo out; echo err >&2; exit 7", false, 5*time.Second)
	if err != nil {
		t.Fatalf("RunShell exit path err: %v", err)
	}
	if res2.ExitCode != 7 || res2.TimedOut || !strings.Contains(res2.Output, "out") || !strings.Contains(res2.Output, "err") {
		t.Fatalf("unexpected exit result: %+v", res2)
	}
}

func TestStripANSIAndOfflineEnv(t *testing.T) {
	if got := StripANSI("\x1b[31mhello\x1b[0m\r\nworld\r"); got != "hello\nworld" {
		t.Fatalf("StripANSI got %q", got)
	}

	home := t.TempDir()
	obin, err := EnsureOfflineBin(home)
	if err != nil {
		t.Fatal(err)
	}
	for _, cmd := range offlineStubCMDs {
		if _, err := os.Stat(filepath.Join(obin, cmd)); err != nil {
			t.Fatalf("missing offline stub %s: %v", cmd, err)
		}
	}
	base := []string{"PATH=/usr/bin", "PASEO_AGENT_ID=abc", "PASEO_WORKSPACE_ID=ws", "PASEO_AGENT_CWD=/tmp", "PASEO_PROGRESS_PLUGIN_DIR=/tmp/pp"}
	hbin, err := EnsureHostGuardBin(home)
	if err != nil {
		t.Fatal(err)
	}
	env := BuildChildEnv(base, EnvOpts{
		Bin:          "/bin/peer",
		RootTopic:    "r1",
		Topic:        "t1",
		Readonly:     true,
		Offline:      true,
		OfflineBin:   obin,
		HostGuardBin: hbin,
	})
	m := map[string]string{}
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok {
			m[k] = v
		}
	}
	for _, dropped := range []string{"PASEO_AGENT_ID", "PASEO_WORKSPACE_ID", "PASEO_AGENT_CWD", "PASEO_PROGRESS_PLUGIN_DIR"} {
		if _, ok := m[dropped]; ok {
			t.Fatalf("expected %s unset", dropped)
		}
	}
	if !strings.HasPrefix(m["PATH"], obin+":"+hbin+":") {
		t.Fatalf("expected PATH prefixed with offline-bin then host-guard-bin, got %q", m["PATH"])
	}
	stubOut, stubErr := exec.Command(filepath.Join(hbin, "paseo-progress"), "start").CombinedOutput()
	if stubErr != nil || !strings.Contains(string(stubOut), "skips host paseo-progress") {
		t.Fatalf("paseo-progress host-guard stub failed: err=%v out=%q", stubErr, string(stubOut))
	}

	// PEER_TAG must be explicitly cleared when opts.Tag == "" so nested peer calls never inherit parent tag.
	envCleared := BuildChildEnv([]string{"PATH=/usr/bin", "PEER_TAG=stale-parent"}, EnvOpts{
		Bin: "/bin/peer", RootTopic: "r1", Topic: "t2", Tag: "",
	})
	for _, kv := range envCleared {
		if k, v, ok := strings.Cut(kv, "="); ok && k == "PEER_TAG" && v != "" {
			t.Fatalf("expected PEER_TAG cleared when opts.Tag empty, got %q", v)
		}
	}
	if m["HTTP_PROXY"] != "http://127.0.0.1:1" || m["NO_PROXY"] != "127.0.0.1,localhost" {
		t.Fatalf("unexpected proxy env: %v", m)
	}
	if m["PEER_READONLY"] != "1" || m["PEER_ROOT_TOPIC"] != "r1" || m["PEER_TOPIC"] != "t1" {
		t.Fatalf("unexpected PEER_* env: %v", m)
	}

	// VerifyEnv forces PYTHONDONTWRITEBYTECODE=1 even if caller had 0
	t.Setenv("PYTHONDONTWRITEBYTECODE", "0")
	venv := VerifyEnv()
	count := 0
	for _, kv := range venv {
		if strings.HasPrefix(kv, "PYTHONDONTWRITEBYTECODE=") {
			count++
			if kv != "PYTHONDONTWRITEBYTECODE=1" {
				t.Fatalf("VerifyEnv did not override PYTHONDONTWRITEBYTECODE: %q", kv)
			}
		}
	}
	if count != 1 {
		t.Fatalf("expected exactly 1 PYTHONDONTWRITEBYTECODE entry, got %d", count)
	}
}

func TestExecWithTimeoutReapsChildren(t *testing.T) {
	dir := t.TempDir()
	lockDir := filepath.Join(dir, "lock")
	roundsDir := filepath.Join(dir, "rounds")
	if err := os.MkdirAll(lockDir, 0o755); err != nil {
		t.Fatal(err)
	}
	pidFile := filepath.Join(dir, "child.pid")
	var out bytes.Buffer
	res, err := ExecWithTimeout(context.Background(), "bash", []string{
		"-c", fmt.Sprintf("sleep 60 & echo $! > %q; sleep 60", pidFile),
	}, ExecOpts{
		Dir:       dir,
		Stdout:    &out,
		Stderr:    &out,
		Timeout:   600 * time.Millisecond,
		LockDir:   lockDir,
		RoundsDir: roundsDir,
	})
	if err != nil {
		t.Fatalf("ExecWithTimeout err: %v", err)
	}
	if !res.TimedOut || res.ExitCode != 124 {
		t.Fatalf("expected TimedOut=true ExitCode=124, got %+v", res)
	}
	b, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatalf("missing child.pid: %v", err)
	}
	cpid, _ := strconv.Atoi(strings.TrimSpace(string(b)))
	time.Sleep(250 * time.Millisecond)
	if pidAlive(cpid) {
		_ = syscall.Kill(cpid, syscall.SIGKILL)
		t.Fatalf("orphan child pid %d still alive after timeout", cpid)
	}
}

func TestReapStalePIDReuseGuard(t *testing.T) {
	dir := t.TempDir()
	lockDir := filepath.Join(dir, "lock")
	roundsDir := filepath.Join(dir, "rounds")
	if err := os.MkdirAll(lockDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(roundsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Spawn an unrelated process in its own session (no marker FD, no matching PEER_ROUND).
	unrelated := exec.Command("sleep", "30")
	unrelated.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := unrelated.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = syscall.Kill(-unrelated.Process.Pid, syscall.SIGKILL)
		_ = unrelated.Wait()
	}()

	tok := "fake-stale-token"
	_ = os.WriteFile(filepath.Join(roundsDir, tok), nil, 0o644)
	_ = os.WriteFile(filepath.Join(lockDir, "round"), []byte(fmt.Sprintf("sid=%d\ntoken=%s\n", unrelated.Process.Pid, tok)), 0o644)

	var stderr bytes.Buffer
	ReapStale(lockDir, roundsDir, &stderr)
	if !pidAlive(unrelated.Process.Pid) {
		t.Fatalf("ReapStale killed unrelated process %d!", unrelated.Process.Pid)
	}
}

func TestExecWithTimeoutOnTimeoutCheckExtendsActiveProcessAndStopsStalled(t *testing.T) {
	// Case 1: soft timeout fires at 120ms, OnTimeoutCheck grants shorter 120ms
	// tracking ticks while process finishes at ~260ms -> succeeds with ExitCode 0!
	checks := 0
	res, err := ExecWithTimeout(context.Background(), "/bin/sh", []string{"-c", "sleep 0.26; echo ok"}, ExecOpts{
		Timeout: 120 * time.Millisecond,
		OnTimeoutCheck: func(elapsed time.Duration, extensions int) time.Duration {
			checks++
			if extensions < 3 {
				return 120 * time.Millisecond
			}
			return 0
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if res.TimedOut || res.ExitCode != 0 || res.Extensions < 1 || checks < 1 {
		t.Fatalf("expected active process to finish via short-timer extension, got res=%+v checks=%d", res, checks)
	}

	// Case 2: hung process gets 1 short tracking tick, then hook returns 0 -> TimedOut 124.
	res2, err := ExecWithTimeout(context.Background(), "/bin/sh", []string{"-c", "sleep 10"}, ExecOpts{
		Timeout: 100 * time.Millisecond,
		OnTimeoutCheck: func(elapsed time.Duration, extensions int) time.Duration {
			if extensions == 0 {
				return 100 * time.Millisecond
			}
			return 0
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !res2.TimedOut || res2.ExitCode != 124 || res2.Extensions != 1 {
		t.Fatalf("expected stalled process to terminate after 1 grace check, got res=%+v", res2)
	}
}

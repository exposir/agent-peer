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
	base := []string{"PATH=/usr/bin", "PASEO_AGENT_ID=abc", "PASEO_WORKSPACE_ID=ws", "PASEO_AGENT_CWD=/tmp"}
	env := BuildChildEnv(base, EnvOpts{
		Bin:        "/bin/peer",
		RootTopic:  "r1",
		Topic:      "t1",
		Readonly:   true,
		Offline:    true,
		OfflineBin: obin,
	})
	m := map[string]string{}
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok {
			m[k] = v
		}
	}
	for _, dropped := range []string{"PASEO_AGENT_ID", "PASEO_WORKSPACE_ID", "PASEO_AGENT_CWD"} {
		if _, ok := m[dropped]; ok {
			t.Fatalf("expected %s unset", dropped)
		}
	}
	if !strings.HasPrefix(m["PATH"], obin+":") {
		t.Fatalf("expected PATH prefixed with offline-bin, got %q", m["PATH"])
	}
	if m["HTTP_PROXY"] != "http://127.0.0.1:1" || m["NO_PROXY"] != "127.0.0.1,localhost" {
		t.Fatalf("unexpected proxy env: %v", m)
	}
	if m["PEER_READONLY"] != "1" || m["PEER_ROOT_TOPIC"] != "r1" || m["PEER_TOPIC"] != "t1" {
		t.Fatalf("unexpected PEER_* env: %v", m)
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

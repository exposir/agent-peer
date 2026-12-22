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
}

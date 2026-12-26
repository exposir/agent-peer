package procgroup

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestRunShellBasicAndTimeoutReap(t *testing.T) {
	res, err := RunShell(context.Background(), "echo hello-peercore", ShellOpts{CWD: t.TempDir()})
	if err != nil || res.ExitCode != 0 || !strings.Contains(res.Output, "hello-peercore") {
		t.Fatalf("basic RunShell failed: res=%+v err=%v", res, err)
	}

	start := time.Now()
	res, err = RunShell(context.Background(), "sleep 30 & sleep 30", ShellOpts{
		CWD:       t.TempDir(),
		Timeout:   200 * time.Millisecond,
		WaitDelay: 300 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("timeout RunShell returned unexpected err=%v", err)
	}
	if !res.TimedOut || res.ExitCode != 124 {
		t.Fatalf("expected TimedOut=true ExitCode=124, got %+v", res)
	}
	if time.Since(start) > 3*time.Second {
		t.Fatalf("timeout reaping took too long: %v", time.Since(start))
	}
}

func TestRunShellExitCodeSignalEnvAndContextCancel(t *testing.T) {
	// Non-zero exit code preserved.
	res, err := RunShell(context.Background(), "echo boom; exit 7", ShellOpts{CWD: t.TempDir()})
	if err != nil || res.TimedOut || res.ExitCode != 7 || !strings.Contains(res.Output, "boom") {
		t.Fatalf("unexpected non-zero exit result: res=%+v err=%v", res, err)
	}

	// Custom Env + sh login mode (hermetic HOME avoids host ~/.profile noise).
	res, err = RunShell(context.Background(), `printf "%s" "$PEERCORE_TEST_ENV"`, ShellOpts{
		ShellBin: "sh",
		Login:    true,
		CWD:      t.TempDir(),
		Env:      []string{"PATH=/usr/bin:/bin", "HOME=" + t.TempDir(), "PEERCORE_TEST_ENV=iso_ok"},
	})
	if err != nil || res.ExitCode != 0 || res.Output != "iso_ok" {
		t.Fatalf("custom env/sh failed: res=%+v err=%v", res, err)
	}

	// Self-terminated by SIGTERM reports 128 + 15 = 143.
	res, err = RunShell(context.Background(), "kill -TERM $$", ShellOpts{CWD: t.TempDir()})
	if err != nil || res.TimedOut || res.ExitCode != 143 {
		t.Fatalf("expected SIGTERM exit 143, got res=%+v err=%v", res, err)
	}

	// Context cancellation reaps grandchild process group promptly.
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(150*time.Millisecond, cancel)
	t0 := time.Now()
	res, _ = RunShell(ctx, "sleep 30 & sleep 30", ShellOpts{
		CWD:       t.TempDir(),
		WaitDelay: 300 * time.Millisecond,
	})
	if res.TimedOut {
		t.Fatalf("manual cancel should not set TimedOut=true: %+v", res)
	}
	if time.Since(t0) > 3*time.Second {
		t.Fatalf("context cancel took too long to reap group: %v", time.Since(t0))
	}
}

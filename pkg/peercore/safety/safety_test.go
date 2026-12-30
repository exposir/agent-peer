package safety

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/exposir/agent-peer/pkg/peercore/worktree"
)

func runGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
	}
	return strings.TrimSpace(string(out))
}

func initTestRepo(t *testing.T) (string, string) {
	t.Helper()
	repo := t.TempDir()
	runGit(t, repo, "init", "-q", "-b", "main")
	runGit(t, repo, "config", "user.email", "test@example.com")
	runGit(t, repo, "config", "user.name", "Tester")
	if err := os.WriteFile(filepath.Join(repo, "app.txt"), []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "add", "app.txt")
	runGit(t, repo, "commit", "-q", "-m", "init")
	sha := runGit(t, repo, "rev-parse", "HEAD")
	return repo, sha
}

func TestProtectedRefsSnapshotAndAutoRestore(t *testing.T) {
	repo, origSHA := initTestRepo(t)
	snap := SnapshotProtectedRefs(repo)
	if snap == nil {
		t.Fatalf("expected non-nil RefSnapshot")
	}
	if got := snap.Refs["refs/heads/main"]; got != origSHA {
		t.Fatalf("snapshot main=%q want %q", got, origSHA)
	}

	// Clean check passes with zero violations.
	if viol := VerifyAndRestoreProtectedRefs(context.Background(), snap); len(viol) != 0 {
		t.Fatalf("unexpected clean violations: %v", viol)
	}

	// Tamper main by adding a commit, then verify automatic rollback.
	if err := os.WriteFile(filepath.Join(repo, "app.txt"), []byte("tampered\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "add", "app.txt")
	runGit(t, repo, "commit", "-q", "-m", "tamper main")

	viol := VerifyAndRestoreProtectedRefs(context.Background(), snap)
	if len(viol) != 1 || !strings.Contains(viol[0], "refs/heads/main") {
		t.Fatalf("expected main violation, got %v", viol)
	}
	afterSHA := worktree.ReadRepoHeadSHA(repo)
	if afterSHA != origSHA {
		t.Fatalf("main was not restored: got %s want %s", afterSHA, origSHA)
	}
}

func TestCheckChangedFilesAndStripEnv(t *testing.T) {
	viol := CheckChangedFiles([]string{
		"internal/app.go",
		".env",
		"sub/secrets/key.pem",
		".git/hooks/pre-commit",
		"custom/locked.txt",
	}, []string{"custom/locked.txt"}, "")
	if len(viol) != 4 {
		t.Fatalf("expected 4 protected path violations, got %v", viol)
	}

	base := []string{"PATH=/usr/bin", "GITHUB_TOKEN=secret", "SSH_AUTH_SOCK=/tmp/sock", "KEEP_ME=1"}
	filtered := StripEnv(base, "EXTRA_SECRET")
	joined := strings.Join(filtered, "\n")
	if strings.Contains(joined, "GITHUB_TOKEN") || strings.Contains(joined, "SSH_AUTH_SOCK") {
		t.Fatalf("secret env keys were not stripped: %s", joined)
	}
	if !strings.Contains(joined, "KEEP_ME=1") || !strings.Contains(joined, "PATH=/usr/bin") {
		t.Fatalf("non-secret env keys dropped: %s", joined)
	}
}

func TestDetectDefaultVerifyCmdAndEvaluateTurn(t *testing.T) {
	repo, baseSHA := initTestRepo(t)
	// Add a Makefile with a passing test target.
	mk := "test:\n\t@echo AUTO_GATE_OK\n"
	if err := os.WriteFile(filepath.Join(repo, "Makefile"), []byte(mk), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "add", "Makefile")
	runGit(t, repo, "commit", "-q", "-m", "add makefile")
	baseSHA = runGit(t, repo, "rev-parse", "HEAD")

	if got := DetectDefaultVerifyCmd(repo); got != "make test" {
		t.Fatalf("DetectDefaultVerifyCmd=%q want %q", got, "make test")
	}

	// Doc-only change should not trigger auto-verify.
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("docs\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	resDoc := EvaluateTurn(context.Background(), EvalOpts{
		WorkDir:    repo,
		BaseSHA:    baseSHA,
		AutoVerify: true,
	})
	if !resDoc.Passed || resDoc.AutoDetected {
		t.Fatalf("doc-only change should skip auto-verify: %+v", resDoc)
	}

	// Code change triggers auto-detected make test.
	if err := os.WriteFile(filepath.Join(repo, "main.go"), []byte("package main\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	resCode := EvaluateTurn(context.Background(), EvalOpts{
		WorkDir:    repo,
		BaseSHA:    baseSHA,
		AutoVerify: true,
	})
	if !resCode.Passed || !resCode.AutoDetected || resCode.EffectiveCmd != "make test" || !strings.Contains(resCode.Output, "AUTO_GATE_OK") {
		t.Fatalf("expected auto-verify pass, got %+v", resCode)
	}

	// Protected file inside new untracked directory must be caught (-uall).
	if err := os.MkdirAll(filepath.Join(repo, "nested"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "nested", ".env"), []byte("SECRET=1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	resViol := EvaluateTurn(context.Background(), EvalOpts{
		WorkDir: repo,
		BaseSHA: baseSHA,
	})
	if resViol.Passed || len(resViol.PathViolations) == 0 {
		t.Fatalf("expected protected path violation for nested/.env, got %+v", resViol)
	}

	// state.go must still trigger auto-verify (not misclassified as state.json/state.md).
	if !HasVerifiableCodeChanges([]string{"internal/state.go"}) {
		t.Fatal("HasVerifiableCodeChanges must return true for state.go")
	}
	if HasVerifiableCodeChanges([]string{"state.json", "STATE.md"}) {
		t.Fatal("HasVerifiableCodeChanges must skip state.json and STATE.md")
	}
}

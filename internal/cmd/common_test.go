package cmd

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestCommonValidatorsScopeAndFSPrimitives(t *testing.T) {
	for _, valid := range []string{"topic-1", "a.b_c-2", "20261224"} {
		if err := validateTopicName(valid); err != nil {
			t.Fatalf("validateTopicName(%q) unexpected err: %v", valid, err)
		}
		if err := validateScopeName(valid); err != nil {
			t.Fatalf("validateScopeName(%q) unexpected err: %v", valid, err)
		}
	}
	for _, invalid := range []string{"", ".", "..", "a/b", "bad space", "../x"} {
		if err := validateTopicName(invalid); err == nil {
			t.Fatalf("validateTopicName(%q) should fail", invalid)
		}
		if err := validateScopeName(invalid); err == nil {
			t.Fatalf("validateScopeName(%q) should fail", invalid)
		}
	}

	if err := validateUsesSpec(""); err != nil {
		t.Fatalf("empty uses should pass: %v", err)
	}
	if err := validateUsesSpec("phone,deploy-1,gpu_0"); err != nil {
		t.Fatalf("valid uses failed: %v", err)
	}
	for _, badUses := range []string{"UPPER", "a,,b", "a,../b", "a b"} {
		if err := validateUsesSpec(badUses); err == nil {
			t.Fatalf("validateUsesSpec(%q) should fail", badUses)
		}
	}

	// PEER_SCOPE & PEER_FROM precedence
	t.Setenv("PEER_SCOPE", "custom-scope")
	t.Setenv("PEER_FROM", "")
	if got := detectedHostScope(); got != "custom-scope" {
		t.Fatalf("detectedHostScope = %q, want custom-scope", got)
	}
	if got := defaultHostScope(); got != "custom-scope" {
		t.Fatalf("defaultHostScope = %q, want custom-scope", got)
	}
	// When PEER_SCOPE is explicitly set (even empty), host auto-detection is bypassed
	if got := resolvePeerFrom(); got != "user" {
		t.Fatalf("resolvePeerFrom with PEER_SCOPE set = %q, want user", got)
	}
	t.Setenv("PEER_SCOPE", "")
	if got := detectedHostScope(); got != "" {
		t.Fatalf("detectedHostScope empty PEER_SCOPE = %q, want empty", got)
	}
	if got := defaultHostScope(); got != "default" {
		t.Fatalf("defaultHostScope empty PEER_SCOPE = %q, want default", got)
	}
	t.Setenv("PEER_FROM", "orchestrator-bot")
	if got := resolvePeerFrom(); got != "orchestrator-bot" {
		t.Fatalf("resolvePeerFrom explicit PEER_FROM = %q", got)
	}

	// FS & KV helpers
	tmp := t.TempDir()
	subDir := filepath.Join(tmp, "sub")
	if err := os.Mkdir(subDir, 0o755); err != nil {
		t.Fatal(err)
	}
	kvFile := filepath.Join(tmp, "meta")
	if err := os.WriteFile(kvFile, []byte("agent=claude\r\ncwd=/tmp/a=b\nagent=ignored-second\n\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	if !dirExists(subDir) || dirExists(kvFile) || dirExists("") {
		t.Fatal("dirExists mismatch")
	}
	if !nonDirExists(kvFile) || !regularFileExists(kvFile) || nonDirExists(subDir) || regularFileExists(subDir) {
		t.Fatal("nonDirExists/regularFileExists mismatch")
	}
	if !pathExists(subDir) || !pathExists(kvFile) || pathExists(filepath.Join(tmp, "nope")) {
		t.Fatal("pathExists mismatch")
	}
	if got := readKVFirstValue(kvFile, "agent"); got != "claude" {
		t.Fatalf("readKVFirstValue first match with CRLF strip = %q, want claude", got)
	}
	if got := readKVFirstValue(kvFile, "cwd"); got != "/tmp/a=b" {
		t.Fatalf("readKVFirstValue preserving '=' in value = %q", got)
	}
	if got := readFileTrimRightNL(kvFile); got[len(got)-1] == '\n' {
		t.Fatalf("readFileTrimRightNL left trailing newline: %q", got)
	}
}

func TestPureGoGitMainTopResolvesRepoAndLinkedWorktreeWithoutSubprocess(t *testing.T) {
	base := t.TempDir()
	realBase, err := filepath.EvalSymlinks(base)
	if err != nil {
		realBase = base
	}

	// 1. Standard git repository layout (.git directory + nested subdir)
	mainRepo := filepath.Join(realBase, "main-repo")
	gitDir := filepath.Join(mainRepo, ".git")
	worktreeMetaDir := filepath.Join(gitDir, "worktrees", "wt-1")
	nestedSrc := filepath.Join(mainRepo, "pkg", "deep")
	for _, d := range []string{worktreeMetaDir, nestedSrc} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(worktreeMetaDir, "commondir"), []byte("../..\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	if got := opsGitMainTop(nestedSrc); got != mainRepo {
		t.Fatalf("opsGitMainTop(nestedSrc) = %q, want %q", got, mainRepo)
	}
	if got := brGitMainTop(nestedSrc); got != mainRepo {
		t.Fatalf("brGitMainTop(nestedSrc) = %q, want %q", got, mainRepo)
	}

	// 2. Linked git worktree (.git text pointer -> mainRepo/.git/worktrees/wt-1 -> commondir ../..)
	linkedWT := filepath.Join(realBase, "linked-wt")
	linkedSub := filepath.Join(linkedWT, "internal", "sub")
	if err := os.MkdirAll(linkedSub, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(linkedWT, ".git"), []byte("gitdir: "+worktreeMetaDir+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	if got := opsGitMainTop(linkedSub); got != mainRepo {
		t.Fatalf("opsGitMainTop(linkedWorktreeSub) = %q, want mainRepo %q", got, mainRepo)
	}

	// 3. Non-git directory outside any .git ancestor returns its canonical directory path
	plainDir := filepath.Join(realBase, "plain-non-git")
	if err := os.MkdirAll(plainDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if got := opsGitMainTop(plainDir); got != plainDir {
		t.Fatalf("opsGitMainTop(plainDir) = %q, want %q", got, plainDir)
	}
}

func TestOpsGitShortStatusPreservesUTF8NonASCIIFilenames(t *testing.T) {
	repo := t.TempDir()
	if err := exec.Command("git", "init", "-q", repo).Run(); err != nil {
		t.Skipf("git unavailable: %v", err)
	}
	cnPath := filepath.Join(repo, "飞书项目架构设计.md")
	if err := os.WriteFile(cnPath, []byte("# 设计\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	got := opsGitShortStatus(repo)
	if !strings.Contains(got, "飞书项目架构设计.md") || strings.Contains(got, `\351`) {
		t.Fatalf("expected unescaped UTF-8 filename in opsGitShortStatus, got: %q", got)
	}
}

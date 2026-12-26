package worktree

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func runGit(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=test",
		"GIT_AUTHOR_EMAIL=test@local",
		"GIT_COMMITTER_NAME=test",
		"GIT_COMMITTER_EMAIL=test@local",
	)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
	}
}

func TestProbePhysicalFiveStatesPureGo(t *testing.T) {
	repo := t.TempDir()
	runGit(t, repo, "init", "-b", "main")
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("hi\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "add", "a.txt")
	runGit(t, repo, "commit", "-m", "init")
	runGit(t, repo, "branch", "peer/feat")

	sha := ReadRepoHeadSHA(repo)
	if !IsHexSHA(sha) {
		t.Fatalf("ReadRepoHeadSHA = %q, want hex sha", sha)
	}

	// 1. cleaned
	if p := ProbePhysical(repo, "", "peer/feat", true); p.State != StateCleaned {
		t.Fatalf("cleaned state = %q", p.State)
	}
	// 2. pending (directory exists)
	wtDir := filepath.Join(t.TempDir(), "wt")
	if err := os.MkdirAll(wtDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if p := ProbePhysical(repo, wtDir, "peer/feat", false); p.State != StatePending || !p.PathExists {
		t.Fatalf("pending probe = %+v", p)
	}
	// 3. branch_only (dir removed, branch exists)
	if err := os.RemoveAll(wtDir); err != nil {
		t.Fatal(err)
	}
	if p := ProbePhysical(repo, wtDir, "peer/feat", false); p.State != StateBranchOnly || !p.BranchExists {
		t.Fatalf("branch_only probe = %+v", p)
	}
	// 4. orphaned (dir removed, branch deleted)
	runGit(t, repo, "branch", "-D", "peer/feat")
	if p := ProbePhysical(repo, wtDir, "peer/feat", false); p.State != StateOrphaned || p.BranchExists {
		t.Fatalf("orphaned probe = %+v", p)
	}
	// 5. unknown (repo unreachable)
	if p := ProbePhysical(filepath.Join(t.TempDir(), "missing-repo"), wtDir, "peer/feat", false); p.State != StateUnknown || p.RepoReachable {
		t.Fatalf("unknown probe = %+v", p)
	}
}

func TestPackedRefsLinkedWorktreeAndDetachedHead(t *testing.T) {
	repo := t.TempDir()
	runGit(t, repo, "init", "-b", "main")
	if err := os.WriteFile(filepath.Join(repo, "f.txt"), []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "add", "f.txt")
	runGit(t, repo, "commit", "-m", "c1")
	runGit(t, repo, "branch", "peer/packed")
	// Pack all refs so refs/heads/peer/packed only exists inside packed-refs.
	runGit(t, repo, "pack-refs", "--all", "--prune")

	_, commonDir, ok := ResolveGitDirs(repo)
	if !ok || !BranchExistsPure(commonDir, "peer/packed") {
		t.Fatalf("BranchExistsPure failed to resolve packed ref in %s", commonDir)
	}
	missingWT := filepath.Join(t.TempDir(), "gone-wt")
	if p := ProbePhysical(repo, missingWT, "peer/packed", false); p.State != StateBranchOnly || !p.BranchExists {
		t.Fatalf("expected StateBranchOnly for packed ref, got %+v", p)
	}

	// Linked git worktree (.git file pointing via gitdir + commondir).
	linkedWT := filepath.Join(t.TempDir(), "linked-wt")
	runGit(t, repo, "worktree", "add", "-b", "peer/linked", linkedWT)
	sym, sha, linkedCommon, ok := ReadHeadPure(linkedWT)
	if !ok || sym != "refs/heads/peer/linked" || !IsHexSHA(sha) {
		t.Fatalf("ReadHeadPure(linkedWT) = (%q,%q,%q,%v)", sym, sha, linkedCommon, ok)
	}
	if !BranchExistsPure(linkedCommon, "peer/packed") {
		t.Fatalf("linked worktree commonDir should resolve main repo packed refs")
	}

	// Detached HEAD returns empty symRef + valid hex SHA.
	runGit(t, linkedWT, "checkout", "--detach")
	dSym, dSHA, _, ok := ReadHeadPure(linkedWT)
	if !ok || dSym != "" || dSHA != sha {
		t.Fatalf("detached ReadHeadPure = (%q,%q,%v), want empty sym and sha=%q", dSym, dSHA, ok, sha)
	}
	runGit(t, repo, "worktree", "remove", "--force", linkedWT)

	// Path traversal refs must be rejected cleanly.
	if got := ReadRefSHA(commonDir, "../../etc/passwd"); got != "" {
		t.Fatalf("expected traversal ref rejected, got %q", got)
	}
	if BranchExistsPure(commonDir, "../../main") {
		t.Fatalf("expected traversal branch rejected")
	}
}

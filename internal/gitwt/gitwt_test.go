package gitwt

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/exposir/agent-peer/internal/store"
)

func setupGitEnv(t *testing.T) {
	t.Helper()
	t.Setenv("GIT_AUTHOR_NAME", "peer-test")
	t.Setenv("GIT_AUTHOR_EMAIL", "peer-test@example.com")
	t.Setenv("GIT_COMMITTER_NAME", "peer-test")
	t.Setenv("GIT_COMMITTER_EMAIL", "peer-test@example.com")
}

func runGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func setupRepo(t *testing.T) (string, *store.Config) {
	t.Helper()
	setupGitEnv(t)
	root := t.TempDir()
	runGit(t, root, "init", "-b", "main")
	writeFile(t, filepath.Join(root, "README.md"), "base\n")
	runGit(t, root, "add", ".")
	runGit(t, root, "commit", "-m", "init")
	cfg := &store.Config{PeerHome: t.TempDir()}
	return root, cfg
}

func TestRepoSlug(t *testing.T) {
	slug := RepoSlug("/tmp/foo/my repo@1")
	if !strings.HasPrefix(slug, "my-repo-1-") {
		t.Fatalf("unexpected slug=%q", slug)
	}
	parts := strings.Split(slug, "-")
	if len(parts) < 2 || len(parts[len(parts)-1]) != 8 {
		t.Fatalf("expected 8-char hash suffix, got %q", slug)
	}
	if slug2 := RepoSlug("/tmp/foo/my repo@1"); slug2 != slug {
		t.Fatalf("slug not deterministic: %q vs %q", slug, slug2)
	}
}

func TestCreateAndReadInfo(t *testing.T) {
	root, cfg := setupRepo(t)
	info, err := Create(cfg, "br1", root, "HEAD")
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	if info.Branch != "peer/br1" {
		t.Fatalf("branch=%q", info.Branch)
	}
	if info.Repo != root || info.BaseRef != "HEAD" || len(info.BaseSHA) != 40 {
		t.Fatalf("unexpected info: %+v", info)
	}
	wantPrefix := filepath.Join(cfg.PeerHome, "worktrees", RepoSlug(root))
	if !strings.HasPrefix(info.Path, wantPrefix) || !strings.HasSuffix(info.Path, "/br1") {
		t.Fatalf("unexpected worktree path: %s", info.Path)
	}
	if st, err := os.Stat(info.Path); err != nil || !st.IsDir() {
		t.Fatalf("worktree dir missing: %v", err)
	}
	got := ReadInfo(cfg.TopicDir("br1"))
	if got != info {
		t.Fatalf("ReadInfo mismatch: got %+v want %+v", got, info)
	}
	raw, _ := os.ReadFile(filepath.Join(cfg.TopicDir("br1"), "worktree"))
	want := "path=" + info.Path + "\nbranch=peer/br1\nrepo=" + root + "\nbase_ref=HEAD\nbase_sha=" + info.BaseSHA + "\n"
	if string(raw) != want {
		t.Fatalf("worktree file mismatch:\n got=%q\nwant=%q", string(raw), want)
	}

	// Branch collision gets peer/<b>-2 suffix.
	runGit(t, root, "branch", "peer/br2")
	info2, err := Create(cfg, "br2", root, "HEAD")
	if err != nil {
		t.Fatalf("Create br2: %v", err)
	}
	if info2.Branch != "peer/br2-2" {
		t.Fatalf("expected peer/br2-2, got %q", info2.Branch)
	}

	if _, err := Create(cfg, "br3", root, "no-such-ref"); err == nil {
		t.Fatal("expected invalid base ref error")
	}
}

func TestPreflightCleanAndConflict(t *testing.T) {
	root, cfg := setupRepo(t)
	info, err := Create(cfg, "b1", root, "HEAD")
	if err != nil {
		t.Fatal(err)
	}

	out, err := PreflightOne(cfg.TopicDir("b1"))
	if err != nil {
		t.Fatalf("expected clean, got err=%v out=%q", err, out)
	}
	want := "分支 b1：branch=peer/b1 ahead=0 dirty=0 check=clean\n"
	if out != want {
		t.Fatalf("preflight output:\n got=%q\nwant=%q", out, want)
	}

	// Dirty worktree blocks preflight.
	writeFile(t, filepath.Join(info.Path, "dirty.txt"), "x\n")
	out, err = PreflightOne(cfg.TopicDir("b1"))
	if err == nil {
		t.Fatalf("expected error for dirty worktree, out=%q", out)
	}
	if !strings.Contains(out, "ahead=0 dirty=1 check=blocked") || !strings.Contains(out, "未提交改动") {
		t.Fatalf("unexpected dirty output: %q", out)
	}
	os.Remove(filepath.Join(info.Path, "dirty.txt"))

	// Commit in worktree: ahead increments, still clean.
	writeFile(t, filepath.Join(info.Path, "feat.txt"), "feature\n")
	runGit(t, info.Path, "add", ".")
	runGit(t, info.Path, "commit", "-m", "feat")
	out, err = PreflightOne(cfg.TopicDir("b1"))
	if err != nil || !strings.Contains(out, "ahead=1 dirty=0 check=clean") {
		t.Fatalf("expected clean ahead=1, out=%q err=%v", out, err)
	}

	// Conflict detection.
	infoC, err := Create(cfg, "b2", root, "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(root, "README.md"), "main-change\n")
	runGit(t, root, "add", "README.md")
	runGit(t, root, "commit", "-m", "main change")
	writeFile(t, filepath.Join(infoC.Path, "README.md"), "branch-change\n")
	runGit(t, infoC.Path, "add", "README.md")
	runGit(t, infoC.Path, "commit", "-m", "branch change")

	out, err = PreflightOne(cfg.TopicDir("b2"))
	if err == nil {
		t.Fatalf("expected conflict error, out=%q", out)
	}
	if !strings.Contains(out, "ahead=1 dirty=0 check=blocked") || !strings.Contains(out, "CONFLICT") {
		t.Fatalf("unexpected conflict output: %q", out)
	}
}

func TestLandOne(t *testing.T) {
	root, cfg := setupRepo(t)
	info, err := Create(cfg, "b1", root, "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(info.Path, "feat.txt"), "feature\n")
	runGit(t, info.Path, "add", ".")
	runGit(t, info.Path, "commit", "-m", "feat")

	// LandOne refuses dirty main tracked files.
	writeFile(t, filepath.Join(root, "README.md"), "uncommitted\n")
	if err := LandOne(cfg.TopicDir("b1")); err == nil || !strings.Contains(err.Error(), "未提交的已跟踪改动") {
		t.Fatalf("expected main-dirty error, got %v", err)
	}
	runGit(t, root, "checkout", "--", "README.md")

	if err := LandOne(cfg.TopicDir("b1")); err != nil {
		t.Fatalf("LandOne: %v", err)
	}
	if _, err := os.Stat(info.Path); !os.IsNotExist(err) {
		t.Fatalf("worktree should be removed, stat err=%v", err)
	}
	if out, _ := gitRun(root, "branch", "--list", "peer/b1"); strings.TrimSpace(out) != "" {
		t.Fatalf("branch peer/b1 should be deleted, got %q", out)
	}
	if _, err := os.Stat(filepath.Join(root, "feat.txt")); err != nil {
		t.Fatalf("merged file missing: %v", err)
	}
	msg := runGit(t, root, "log", "-1", "--pretty=%s")
	if msg != "peer: merge peer/b1" {
		t.Fatalf("merge commit message=%q", msg)
	}
	got := ReadInfo(cfg.TopicDir("b1"))
	if got.Cleaned == "" {
		t.Fatal("expected cleaned=<now> appended")
	}

	// Idempotent: second call on cleaned worktree is a no-op.
	if err := LandOne(cfg.TopicDir("b1")); err != nil {
		t.Fatalf("LandOne idempotent: %v", err)
	}
}

func TestCleanupOne(t *testing.T) {
	root, cfg := setupRepo(t)

	// Empty branch (dirty=0, ahead=0) gets cleaned.
	info1, err := Create(cfg, "c1", root, "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	if err := CleanupOne(cfg.TopicDir("c1")); err != nil {
		t.Fatalf("CleanupOne clean: %v", err)
	}
	if _, err := os.Stat(info1.Path); !os.IsNotExist(err) {
		t.Fatalf("c1 worktree should be removed, err=%v", err)
	}
	if ReadInfo(cfg.TopicDir("c1")).Cleaned == "" {
		t.Fatal("c1 cleaned field missing")
	}

	// Ahead branch is retained.
	info2, err := Create(cfg, "c2", root, "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(info2.Path, "a.txt"), "a\n")
	runGit(t, info2.Path, "add", ".")
	runGit(t, info2.Path, "commit", "-m", "a")
	if err := CleanupOne(cfg.TopicDir("c2")); err != nil {
		t.Fatalf("CleanupOne ahead: %v", err)
	}
	if _, err := os.Stat(info2.Path); err != nil {
		t.Fatalf("c2 worktree should be retained: %v", err)
	}
	if ReadInfo(cfg.TopicDir("c2")).Cleaned != "" {
		t.Fatal("c2 should not be marked cleaned")
	}

	// Dirty branch is retained.
	info3, err := Create(cfg, "c3", root, "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(info3.Path, "dirty.txt"), "d\n")
	if err := CleanupOne(cfg.TopicDir("c3")); err != nil {
		t.Fatalf("CleanupOne dirty: %v", err)
	}
	if _, err := os.Stat(info3.Path); err != nil {
		t.Fatalf("c3 worktree should be retained: %v", err)
	}
}

func TestDropCleanup(t *testing.T) {
	root, cfg := setupRepo(t)
	info, err := Create(cfg, "d1", root, "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(info.Path, "a.txt"), "a\n")
	runGit(t, info.Path, "add", ".")
	runGit(t, info.Path, "commit", "-m", "a")

	if err := DropCleanup(cfg.TopicDir("d1"), false); err == nil {
		t.Fatal("expected refusal for unmerged commit")
	} else if !strings.Contains(err.Error(), "确认丢弃请加 --force") || !strings.Contains(err.Error(), "未合并提交（1）") {
		t.Fatalf("unexpected error: %v", err)
	}
	if _, err := os.Stat(info.Path); err != nil {
		t.Fatalf("worktree should still exist: %v", err)
	}

	if err := DropCleanup(cfg.TopicDir("d1"), true); err != nil {
		t.Fatalf("DropCleanup force: %v", err)
	}
	if _, err := os.Stat(info.Path); !os.IsNotExist(err) {
		t.Fatalf("worktree should be removed, err=%v", err)
	}
	if out, _ := gitRun(root, "branch", "--list", "peer/d1"); strings.TrimSpace(out) != "" {
		t.Fatalf("branch should be deleted, got %q", out)
	}
	if ReadInfo(cfg.TopicDir("d1")).Cleaned == "" {
		t.Fatal("cleaned field missing")
	}

	// Dirty-only refusal.
	info2, err := Create(cfg, "d2", root, "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(info2.Path, "dirty.txt"), "d\n")
	if err := DropCleanup(cfg.TopicDir("d2"), false); err == nil || !strings.Contains(err.Error(), "未提交改动（1）") {
		t.Fatalf("expected dirty refusal, got %v", err)
	}
	if err := DropCleanup(cfg.TopicDir("d2"), true); err != nil {
		t.Fatalf("force drop dirty: %v", err)
	}
}

func TestProtectCheck(t *testing.T) {
	root, cfg := setupRepo(t)
	baseSHA := runGit(t, root, "rev-parse", "HEAD")

	writeFile(t, filepath.Join(root, "tests", "a_test.txt"), "test\n")
	writeFile(t, filepath.Join(root, "tests-backup", "b_test.txt"), "backup\n")
	runGit(t, root, "add", ".")
	runGit(t, root, "commit", "-m", "add tests")
	writeFile(t, filepath.Join(root, "tests", "untracked_test.txt"), "u\n")

	hits, err := ProtectCheck(root, baseSHA, []string{"tests"})
	if err != nil {
		t.Fatalf("ProtectCheck: %v", err)
	}
	want := []string{"tests/a_test.txt", "tests/untracked_test.txt"}
	if len(hits) != len(want) || hits[0] != want[0] || hits[1] != want[1] {
		t.Fatalf("hits=%v want=%v", hits, want)
	}

	// tests-backup must not be matched by protect=tests; trailing slash and comma lists handled.
	hits, err = ProtectCheck(root, baseSHA, []string{"tests-backup/"})
	if err != nil {
		t.Fatal(err)
	}
	if len(hits) != 1 || hits[0] != "tests-backup/b_test.txt" {
		t.Fatalf("tests-backup hits=%v", hits)
	}
	hits, err = ProtectCheck(root, baseSHA, []string{"other,tests-backup"})
	if err != nil {
		t.Fatal(err)
	}
	if len(hits) != 1 || hits[0] != "tests-backup/b_test.txt" {
		t.Fatalf("comma spec hits=%v", hits)
	}

	_ = cfg
}

func TestDiffForVerify(t *testing.T) {
	root, _ := setupRepo(t)
	baseSHA := runGit(t, root, "rev-parse", "HEAD")

	writeFile(t, filepath.Join(root, "README.md"), "base\nchanged\n")
	status, stat, body := DiffForVerify(root, "")
	if !strings.Contains(status, "README.md") || stat == "" || !strings.Contains(body, "+changed") {
		t.Fatalf("unexpected diff for HEAD: status=%q stat=%q body=%q", status, stat, body)
	}

	// Truncation at 24000 bytes for committed diff.
	big := strings.Repeat("x\n", 12000) // 24000 bytes
	writeFile(t, filepath.Join(root, "big.txt"), big)
	runGit(t, root, "add", "big.txt")
	runGit(t, root, "commit", "-m", "big")
	_, _, body = DiffForVerify(root, baseSHA)
	if len(body) > 24000 {
		t.Fatalf("body not truncated: len=%d", len(body))
	}
	if len(body) == 0 {
		t.Fatal("expected non-empty diff body")
	}

	// Non-git directory returns empty.
	status, stat, body = DiffForVerify(t.TempDir(), "")
	if status != "" || stat != "" || body != "" {
		t.Fatalf("non-git should be empty: %q %q %q", status, stat, body)
	}
}

func TestLandOneRepoMergeLockBoundedWaitAndStaleTakeover(t *testing.T) {
	root, cfg := setupRepo(t)
	info, err := Create(cfg, "lm1", root, "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(info.Path, "feat.txt"), "feature\n")
	runGit(t, info.Path, "add", ".")
	runGit(t, info.Path, "commit", "-m", "feat")

	lockDir := repoMergeLockDir(root)
	if !strings.Contains(filepath.Base(lockDir), "peer-merge-") || filepath.Base(filepath.Dir(lockDir)) != ".git" {
		t.Fatalf("unexpected repo merge lock dir: %s", lockDir)
	}
	if lockDir2 := repoMergeLockDir(root + "/."); lockDir2 != lockDir {
		t.Fatalf("repo merge lock dir not canonical: %s vs %s", lockDir2, lockDir)
	}

	// A live external holder blocks LandOne within the bounded wait.
	holder := exec.Command("sleep", "30")
	if err := holder.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = holder.Process.Kill()
		_ = holder.Wait()
	}()
	writeFile(t, filepath.Join(lockDir, "pid"), fmt.Sprintf("%d\n", holder.Process.Pid))
	t.Setenv("PEER_MERGE_LOCK_WAIT", "0")
	start := time.Now()
	err = LandOne(cfg.TopicDir("lm1"))
	if err == nil || !strings.Contains(err.Error(), "合并锁") {
		t.Fatalf("expected merge lock timeout, got %v", err)
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("bounded wait exceeded: %s", elapsed)
	}
	if _, serr := os.Stat(filepath.Join(root, "feat.txt")); !os.IsNotExist(serr) {
		t.Fatalf("land must not merge while repo lock held: %v", serr)
	}

	// Dead holder is detected and taken over; the merge then completes.
	_ = holder.Process.Kill()
	_ = holder.Wait()
	t.Setenv("PEER_MERGE_LOCK_WAIT", "2")
	if err := LandOne(cfg.TopicDir("lm1")); err != nil {
		t.Fatalf("LandOne after dead holder: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "feat.txt")); err != nil {
		t.Fatalf("merged file missing: %v", err)
	}
	if _, err := os.Stat(lockDir); !os.IsNotExist(err) {
		t.Fatalf("repo merge lock should be released, stat err=%v", err)
	}
}

func TestDropCleanupPrunesStaleWorktreeMetadata(t *testing.T) {
	root, cfg := setupRepo(t)
	info, err := Create(cfg, "pr1", root, "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(info.Path); err != nil {
		t.Fatal(err)
	}
	if err := DropCleanup(cfg.TopicDir("pr1"), false); err != nil {
		t.Fatalf("DropCleanup with missing worktree dir: %v", err)
	}
	out, _ := gitRun(root, "worktree", "list", "--porcelain")
	if strings.Contains(out, info.Path) {
		t.Fatalf("stale worktree metadata not pruned:\n%s", out)
	}
}

func TestInspectFiveStates(t *testing.T) {
	root, cfg := setupRepo(t)

	if got := Inspect(cfg.TopicDir("no-meta")); got.State != "none" {
		t.Fatalf("missing worktree file state=%q want none", got.State)
	}

	cleanedDir := cfg.TopicDir("cleaned-meta")
	writeFile(t, filepath.Join(cleanedDir, "worktree"), "path=/missing\nbranch=peer/x\nrepo="+root+"\ncleaned=2026-01-01\n")
	if got := Inspect(cleanedDir); got.State != "cleaned" {
		t.Fatalf("cleaned state=%q want cleaned", got.State)
	}

	info, err := Create(cfg, "st-pending", root, "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	pending := Inspect(cfg.TopicDir("st-pending"))
	if pending.State != "pending" || !pending.PathExists || !pending.RepoReachable {
		t.Fatalf("pending inspect=%+v", pending)
	}

	if err := os.RemoveAll(info.Path); err != nil {
		t.Fatal(err)
	}
	branchOnly := Inspect(cfg.TopicDir("st-pending"))
	if branchOnly.State != "branch_only" || branchOnly.PathExists || !branchOnly.BranchExists || !branchOnly.RepoReachable {
		t.Fatalf("branch_only inspect=%+v", branchOnly)
	}

	runGit(t, root, "worktree", "prune")
	runGit(t, root, "branch", "-D", info.Branch)
	orphaned := Inspect(cfg.TopicDir("st-pending"))
	if orphaned.State != "orphaned" || orphaned.PathExists || orphaned.BranchExists || !orphaned.RepoReachable {
		t.Fatalf("orphaned inspect=%+v", orphaned)
	}

	unknownDir := cfg.TopicDir("st-unknown")
	writeFile(t, filepath.Join(unknownDir, "worktree"), "path=/missing/wt\nbranch=peer/nope\nrepo="+filepath.Join(t.TempDir(), "missing-repo")+"\n")
	unknown := Inspect(unknownDir)
	if unknown.State != "unknown" || unknown.RepoReachable {
		t.Fatalf("unknown inspect=%+v", unknown)
	}
}

func TestCleanupAndDropSelfHealMissingWorktreeDirectory(t *testing.T) {
	root, cfg := setupRepo(t)

	// Orphaned metadata: path and branch both gone -> mark cleaned with reason, never merged.
	orphInfo, err := Create(cfg, "heal-orphan", root, "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(orphInfo.Path); err != nil {
		t.Fatal(err)
	}
	runGit(t, root, "worktree", "prune")
	runGit(t, root, "branch", "-D", orphInfo.Branch)
	bdir := cfg.TopicDir("heal-orphan")
	if err := CleanupOne(bdir); err != nil {
		t.Fatalf("CleanupOne orphaned: %v", err)
	}
	kv := store.ParseKV(filepath.Join(bdir, "worktree"))
	if kv["cleaned"] == "" || kv["cleaned_reason"] != "worktree-and-branch-missing" {
		t.Fatalf("orphaned cleanup metadata=%v", kv)
	}
	if _, err := os.Stat(filepath.Join(bdir, "merged")); !os.IsNotExist(err) {
		t.Fatalf("orphaned repair must not fabricate merged marker: %v", err)
	}

	// Branch-only with clean branch -> CleanupOne removes branch and marks cleaned.
	boInfo, err := Create(cfg, "heal-bo", root, "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(boInfo.Path); err != nil {
		t.Fatal(err)
	}
	bdir = cfg.TopicDir("heal-bo")
	runGit(t, root, "worktree", "prune")
	if err := CleanupOne(bdir); err != nil {
		t.Fatalf("CleanupOne branch_only: %v", err)
	}
	if _, err := gitRun(root, "show-ref", "--verify", "--quiet", "refs/heads/"+boInfo.Branch); err == nil {
		t.Fatalf("branch %s should be removed", boInfo.Branch)
	}
	if kv := store.ParseKV(filepath.Join(bdir, "worktree")); kv["cleaned"] == "" || kv["cleaned_reason"] != "worktree-dir-missing" {
		t.Fatalf("branch_only cleanup metadata=%v", kv)
	}

	// Branch-only with ahead commit: CleanupOne retains, DropCleanup refuses without force and cleans with force.
	aheadInfo, err := Create(cfg, "heal-ahead", root, "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(aheadInfo.Path, "a.txt"), "a\n")
	runGit(t, aheadInfo.Path, "add", ".")
	runGit(t, aheadInfo.Path, "commit", "-m", "ahead")
	if err := os.RemoveAll(aheadInfo.Path); err != nil {
		t.Fatal(err)
	}
	runGit(t, root, "worktree", "prune")
	bdir = cfg.TopicDir("heal-ahead")
	if err := CleanupOne(bdir); err != nil {
		t.Fatalf("CleanupOne ahead branch_only: %v", err)
	}
	if _, err := gitRun(root, "show-ref", "--verify", "--quiet", "refs/heads/"+aheadInfo.Branch); err != nil {
		t.Fatalf("ahead branch must be retained: %v", err)
	}
	if ReadInfo(bdir).Cleaned != "" {
		t.Fatal("ahead branch_only must not be marked cleaned")
	}
	if err := DropCleanup(bdir, false); err == nil || !strings.Contains(err.Error(), "未合并提交（1）") {
		t.Fatalf("DropCleanup branch_only ahead should refuse, got %v", err)
	}
	if err := DropCleanup(bdir, true); err != nil {
		t.Fatalf("DropCleanup branch_only force: %v", err)
	}
	if kv := store.ParseKV(filepath.Join(bdir, "worktree")); kv["cleaned"] == "" || kv["cleaned_reason"] != "worktree-dir-missing" {
		t.Fatalf("branch_only drop metadata=%v", kv)
	}

	// Unknown repo must stay untouched.
	unknownDir := cfg.TopicDir("heal-unknown")
	writeFile(t, filepath.Join(unknownDir, "worktree"), "path=/missing/wt\nbranch=peer/x\nrepo="+filepath.Join(t.TempDir(), "missing")+"\n")
	if err := CleanupOne(unknownDir); err != nil {
		t.Fatalf("CleanupOne unknown: %v", err)
	}
	if ReadInfo(unknownDir).Cleaned != "" {
		t.Fatal("unknown repo must not be marked cleaned")
	}
}

func TestLandOneRecordsLandedSHAAndRemovesBranch(t *testing.T) {
	root, cfg := setupRepo(t)
	info, err := Create(cfg, "land-sha", root, "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(info.Path, "sha.txt"), "sha\n")
	runGit(t, info.Path, "add", ".")
	runGit(t, info.Path, "commit", "-m", "sha")
	headSHA := runGit(t, info.Path, "rev-parse", "HEAD")
	bdir := cfg.TopicDir("land-sha")

	if err := LandOne(bdir); err != nil {
		t.Fatalf("LandOne: %v", err)
	}
	got := ReadInfo(bdir)
	if got.LandedSHA != headSHA {
		t.Fatalf("landed_sha=%q want %q", got.LandedSHA, headSHA)
	}
	if got.Cleaned == "" {
		t.Fatal("cleaned marker missing after LandOne")
	}
	if _, err := gitRun(root, "show-ref", "--verify", "--quiet", "refs/heads/"+info.Branch); err == nil {
		t.Fatalf("branch %s should be deleted after LandOne", info.Branch)
	}
	entries, err := os.ReadDir(bdir)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.Contains(entry.Name(), ".tmp.") {
			t.Fatalf("atomic metadata write left temp file %q", entry.Name())
		}
	}
}

func TestLandOneHelperProcess(t *testing.T) {
	branchDir := os.Getenv("GITWT_HELPER_LAND")
	if branchDir == "" {
		return
	}
	if err := LandOne(branchDir); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	os.Exit(0)
}

func TestLandOneConcurrentProcessesSerialize(t *testing.T) {
	root, cfg := setupRepo(t)
	mk := func(branch, file string) string {
		t.Helper()
		info, err := Create(cfg, branch, root, "HEAD")
		if err != nil {
			t.Fatal(err)
		}
		writeFile(t, filepath.Join(info.Path, file), branch+"\n")
		runGit(t, info.Path, "add", ".")
		runGit(t, info.Path, "commit", "-m", branch)
		return cfg.TopicDir(branch)
	}
	d1 := mk("cc1", "cc1.txt")
	d2 := mk("cc2", "cc2.txt")

	errs := make(chan error, 2)
	for _, d := range []string{d1, d2} {
		d := d
		go func() {
			c := exec.Command(os.Args[0], "-test.run=^TestLandOneHelperProcess$")
			c.Env = append(os.Environ(), "GITWT_HELPER_LAND="+d, "PEER_MERGE_LOCK_WAIT=30")
			out, err := c.CombinedOutput()
			if err != nil {
				errs <- fmt.Errorf("land %s failed: %v\n%s", d, err, out)
				return
			}
			errs <- nil
		}()
	}
	for i := 0; i < 2; i++ {
		if err := <-errs; err != nil {
			t.Fatal(err)
		}
	}
	for _, f := range []string{"cc1.txt", "cc2.txt"} {
		if _, err := os.Stat(filepath.Join(root, f)); err != nil {
			t.Fatalf("missing merged %s: %v", f, err)
		}
	}
	logOut, _ := gitRun(root, "log", "--pretty=%s")
	if !strings.Contains(logOut, "peer: merge peer/cc1") || !strings.Contains(logOut, "peer: merge peer/cc2") {
		t.Fatalf("missing merge commits:\n%s", logOut)
	}
}

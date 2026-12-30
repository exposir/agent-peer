package cmd

import (
	"bytes"
	"compress/gzip"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/exposir/agent-peer/internal/board"
	"github.com/exposir/agent-peer/internal/gitwt"
	"github.com/exposir/agent-peer/internal/store"
)

func TestGCReconcilesOrphanWorktreeMetadata(t *testing.T) {
	home := btSetupHome(t)
	repo := btSetupRepo(t)
	btMkTopic(t, home, "main1", "claude", "s-main", repo)
	b := "main1.b1-orphan"
	if _, err := gitwt.Create(store.LoadConfig(), b, repo, "HEAD"); err != nil {
		t.Fatalf("gitwt.Create: %v", err)
	}
	bdir := filepath.Join(home, "topics", b)
	btWrite(t, filepath.Join(bdir, "parent"), "main1\n")
	btWrite(t, filepath.Join(bdir, "task"), "task\n")
	if err := store.MetaWrite(bdir, "claude", "s-b", repo); err != nil {
		t.Fatal(err)
	}
	if err := store.AppendTranscript(bdir, "claude", "done"); err != nil {
		t.Fatal(err)
	}
	info := gitwt.ReadInfo(bdir)
	if err := os.RemoveAll(info.Path); err != nil {
		t.Fatal(err)
	}
	btGit(t, repo, "worktree", "prune")
	btGit(t, repo, "branch", "-D", info.Branch)

	a, out, errb := btNewApp(t, "")
	if rc := a.cmdGC(nil); rc != 0 {
		t.Fatalf("gc dry-run rc=%d out=%q err=%q", rc, out.String(), errb.String())
	}
	if !strings.Contains(out.String(), "孤立 worktree 标记（可修复）："+b+"（目录与分支均已不存在）") {
		t.Fatalf("dry-run missing orphan report:\n%s", out.String())
	}
	if !strings.Contains(out.String(), "加 --yes") {
		t.Fatalf("dry-run must request --yes for orphan worktree:\n%s", out.String())
	}
	if store.WtGet(bdir, "cleaned") != "" {
		t.Fatal("dry-run must not mutate worktree metadata")
	}

	a, out, errb = btNewApp(t, "")
	if rc := a.cmdGC([]string{"--yes"}); rc != 0 {
		t.Fatalf("gc --yes rc=%d out=%q err=%q", rc, out.String(), errb.String())
	}
	if !strings.Contains(out.String(), "孤立 worktree 标记（已修复）："+b+"（目录与分支均已不存在）") {
		t.Fatalf("apply missing orphan repair report:\n%s", out.String())
	}
	kv := store.ParseKV(filepath.Join(bdir, "worktree"))
	if kv["cleaned"] == "" || kv["cleaned_reason"] != "worktree-and-branch-missing" {
		t.Fatalf("orphan repair metadata=%v", kv)
	}
	if brFileExists(filepath.Join(bdir, "merged")) {
		t.Fatal("orphan repair must not fabricate merged marker")
	}
	if st := store.StateRead(bdir); st != nil && st.Status == "merged" {
		t.Fatalf("orphan repair must not write merged state: %+v", st)
	}
}

func TestMergeLandOrphanedWorktreePrecheckHint(t *testing.T) {
	home := btSetupHome(t)
	repo := btSetupRepo(t)
	btMkTopic(t, home, "main1", "claude", "s-main", repo)
	b := "main1.b1-orphan-check"
	if _, err := gitwt.Create(store.LoadConfig(), b, repo, "HEAD"); err != nil {
		t.Fatal(err)
	}
	bdir := filepath.Join(home, "topics", b)
	btWrite(t, filepath.Join(bdir, "parent"), "main1\n")
	if err := store.MetaWrite(bdir, "claude", "s-b", repo); err != nil {
		t.Fatal(err)
	}
	if err := store.AppendTranscript(bdir, "claude", "done"); err != nil {
		t.Fatal(err)
	}
	info := gitwt.ReadInfo(bdir)
	if err := os.RemoveAll(info.Path); err != nil {
		t.Fatal(err)
	}
	btGit(t, repo, "worktree", "prune")
	btGit(t, repo, "branch", "-D", info.Branch)

	a, _, errb := btNewApp(t, "")
	if rc := a.cmdMerge([]string{b, "--scope", "S", "--land"}); rc != 1 {
		t.Fatalf("orphan land precheck rc=%d stderr=%q", rc, errb.String())
	}
	for _, want := range []string{
		"worktree 与分支均已不存在",
		"peer gc --yes",
		"peer merge " + b + " --no-ask",
	} {
		if !strings.Contains(errb.String(), want) {
			t.Fatalf("orphan precheck stderr missing %q: %q", want, errb.String())
		}
	}
}

func TestMergeUnmergedLandSkipsCleanedWorktree(t *testing.T) {
	home := btSetupHome(t)
	repo := btSetupRepo(t)
	btMkTopic(t, home, "main1", "claude", "s-main", repo)
	b := "main1.b1-cleaned"
	bdir := btMkTopic(t, home, b, "claude", "s-b", repo)
	btWrite(t, filepath.Join(bdir, "parent"), "main1\n")
	btWrite(t, filepath.Join(bdir, "worktree"),
		"path=/missing/wt\nbranch=peer/"+b+"\nrepo="+repo+"\ncleaned=2026-01-01 00:00:00 CST\n")
	btWrite(t, filepath.Join(filepath.Join(home, "topics", "main1"), "branches"), b+"\n")

	a, out, errb := btNewApp(t, "")
	rc := a.cmdMerge([]string{"--unmerged", "--from", "main1", "--land", "--scope", "S", "--no-ask"})
	if rc != 1 || !strings.Contains(errb.String(), "主话题 main1 没有待合并的分支") {
		t.Fatalf("cleaned worktree must be skipped under --land, rc=%d out=%q err=%q", rc, out.String(), errb.String())
	}
	if brFileExists(filepath.Join(bdir, "merged")) {
		t.Fatal("skipped cleaned worktree must not receive merged marker")
	}
}

func btWriteGzip(t *testing.T, path, content string) {
	t.Helper()
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	if _, err := zw.Write([]byte(content)); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	btWrite(t, path, buf.String())
}

func btReadGzip(t *testing.T, path string) string {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	zr, err := gzip.NewReader(f)
	if err != nil {
		t.Fatal(err)
	}
	defer zr.Close()
	b, err := io.ReadAll(zr)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestGCYesDoesNotTouchUnchangedBranchesMtime(t *testing.T) {
	e := newCoreTestEnv(t)
	home := e.home
	mainDir := btMkTopic(t, home, "main1", "claude", "s-main", e.work)
	b := "main1.b1-keep"
	bDir := btMkTopic(t, home, b, "claude", "s-b", e.work)
	btWrite(t, filepath.Join(bDir, "parent"), "main1\n")
	branchesPath := filepath.Join(mainDir, "branches")
	btWrite(t, branchesPath, b+"\n")
	scopeDir := filepath.Join(home, "current", "S")
	btWrite(t, filepath.Join(scopeDir, "claude"), "main1\n")
	btWrite(t, filepath.Join(scopeDir, ".last"), "claude\n")
	btWrite(t, filepath.Join(scopeDir, ".topics"), "main1\n"+b+"\n")

	past := time.Now().Add(-2 * time.Hour).Truncate(time.Second)
	for _, p := range []string{branchesPath, mainDir, scopeDir, bDir} {
		if err := os.Chtimes(p, past, past); err != nil {
			t.Fatal(err)
		}
	}
	rc, out, errS := e.run([]string{"gc", "--yes"}, "")
	if rc != 0 {
		t.Fatalf("gc --yes rc=%d out=%q err=%q", rc, out, errS)
	}
	if got, err := os.ReadFile(branchesPath); err != nil || string(got) != b+"\n" {
		t.Fatalf("branches content changed: %q err=%v", string(got), err)
	}
	for _, p := range []string{branchesPath, mainDir, scopeDir} {
		fi, err := os.Stat(p)
		if err != nil {
			t.Fatalf("stat %s: %v", p, err)
		}
		if !fi.ModTime().Equal(past) {
			t.Fatalf("%s mtime changed: got %v want %v", p, fi.ModTime(), past)
		}
	}
	if _, err := os.Stat(scopeDir); err != nil {
		t.Fatalf("unchanged scope dir removed: %v", err)
	}
}

func TestGCTopicDryRunDoesNotCreateGuardFile(t *testing.T) {
	e := newCoreTestEnv(t)
	d := btMkTopic(t, e.home, "t1", "claude", "s1", e.work)
	lockDir := filepath.Join(d, "lock")
	if err := os.MkdirAll(lockDir, 0o755); err != nil {
		t.Fatal(err)
	}
	btWrite(t, filepath.Join(lockDir, "pid"), "2147483646\n")
	guardPath := filepath.Join(e.home, ".guards", "topic-t1-lock.guard")

	rc, out, errS := e.run([]string{"gc", "--topic", "t1"}, "")
	if rc != 0 || !strings.Contains(out, "残留锁（可删）："+lockDir) {
		t.Fatalf("dry-run rc=%d out=%q err=%q", rc, out, errS)
	}
	if _, err := os.Stat(guardPath); !os.IsNotExist(err) {
		t.Fatalf("dry-run created guard file %s: %v", guardPath, err)
	}
	if _, err := os.Stat(filepath.Join(e.home, ".guards")); !os.IsNotExist(err) {
		t.Fatalf("dry-run created .guards dir: %v", err)
	}
	if _, err := os.Stat(lockDir); err != nil {
		t.Fatalf("dry-run removed lock dir: %v", err)
	}

	rc, out, errS = e.run([]string{"gc", "--topic", "t1", "--yes"}, "")
	if rc != 0 || !strings.Contains(out, "残留锁（已删）："+lockDir) {
		t.Fatalf("gc --yes rc=%d out=%q err=%q", rc, out, errS)
	}
	if _, err := os.Stat(lockDir); !os.IsNotExist(err) {
		t.Fatalf("gc --yes did not remove stale lock: %v", err)
	}
}

func TestBoardReadOnlyCLIZeroWriteSideEffects(t *testing.T) {
	e := newCoreTestEnv(t)
	d := btMkTopic(t, e.home, "board-topic", "claude", "s-board", e.work)
	if _, err := board.AppendPost(d, "alice", "", "decision", "seed", nil, nil); err != nil {
		t.Fatal(err)
	}
	tid, err := board.TaskAdd(d, "task one", "", nil, "", "", "coord", "", true)
	if err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(d, "board.db")
	past := time.Now().Add(-2 * time.Hour).Truncate(time.Second)
	if err := os.Chtimes(dbPath, past, past); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(d, past, past); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadDir(d)
	if err != nil {
		t.Fatal(err)
	}
	rc, out, errS := e.run([]string{"read", "board-topic", "--scope", "S"}, "")
	if rc != 0 || !strings.Contains(out, "seed") {
		t.Fatalf("peer read rc=%d out=%q err=%q", rc, out, errS)
	}
	rc, out, errS = e.run([]string{"task", "list", "board-topic", "--scope", "S"}, "")
	if rc != 0 || !strings.Contains(out, "T#") {
		t.Fatalf("peer task list rc=%d out=%q err=%q", rc, out, errS)
	}
	rc, out, errS = e.run([]string{"task", "show", strconv.Itoa(tid), "--topic", "board-topic", "--scope", "S"}, "")
	if rc != 0 || !strings.Contains(out, "task one") {
		t.Fatalf("peer task show rc=%d out=%q err=%q", rc, out, errS)
	}
	if fi, err := os.Stat(dbPath); err != nil || !fi.ModTime().Equal(past) {
		t.Fatalf("board.db mtime changed: fi=%v err=%v want=%v", fi, err, past)
	}
	if fi, err := os.Stat(d); err != nil || !fi.ModTime().Equal(past) {
		t.Fatalf("topic dir mtime changed: fi=%v err=%v want=%v", fi, err, past)
	}
	after, err := os.ReadDir(d)
	if err != nil || len(after) != len(before) {
		t.Fatalf("readonly CLI commands changed topic dir entries: before=%d after=%d err=%v", len(before), len(after), err)
	}
}

func TestGCCompressPreservesLogMtimeAndRecoversDuplicate(t *testing.T) {
	e := newCoreTestEnv(t)
	oldTime := time.Now().Add(-72 * time.Hour).Truncate(time.Second)

	d := btMkTopic(t, e.home, "old-mtime", "claude", "s-a", e.work)
	if err := store.StateWrite(d, "waiting", 0, "", ""); err != nil {
		t.Fatal(err)
	}
	logA := filepath.Join(d, "raw", "001-claude.log")
	btWrite(t, logA, "history log content A\n")
	if err := os.Chtimes(logA, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	rawDir := filepath.Join(d, "raw")
	rawTime := time.Now().Add(-96 * time.Hour).Truncate(time.Second)
	if err := os.Chtimes(rawDir, rawTime, rawTime); err != nil {
		t.Fatal(err)
	}

	d2 := btMkTopic(t, e.home, "dup-valid", "claude", "s-b", e.work)
	if err := store.StateWrite(d2, "waiting", 0, "", ""); err != nil {
		t.Fatal(err)
	}
	logB := filepath.Join(d2, "raw", "001-claude.log")
	btWrite(t, logB, "already compressed content\n")
	if err := os.Chtimes(logB, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	btWriteGzip(t, logB+".gz", "already compressed content\n")

	d3 := btMkTopic(t, e.home, "dup-corrupt", "claude", "s-c", e.work)
	if err := store.StateWrite(d3, "waiting", 0, "", ""); err != nil {
		t.Fatal(err)
	}
	logC := filepath.Join(d3, "raw", "001-claude.log")
	btWrite(t, logC, "recompress content\n")
	if err := os.Chtimes(logC, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	btWrite(t, logC+".gz", "not a gzip stream")

	rc, out, errS := e.run([]string{"gc", "--yes", "--compress-days", "1"}, "")
	if rc != 0 {
		t.Fatalf("gc compress rc=%d out=%q err=%q", rc, out, errS)
	}
	if !strings.Contains(out, "日志压缩（已压缩）：") {
		t.Fatalf("compress output missing marker:\n%s", out)
	}

	gzA := logA + ".gz"
	if _, err := os.Stat(logA); !os.IsNotExist(err) {
		t.Fatalf("logA not removed: %v", err)
	}
	gfi, err := os.Stat(gzA)
	if err != nil {
		t.Fatal(err)
	}
	if !gfi.ModTime().Equal(oldTime) {
		t.Fatalf("gz mtime=%v want %v", gfi.ModTime(), oldTime)
	}
	if got := btReadGzip(t, gzA); got != "history log content A\n" {
		t.Fatalf("gz content=%q", got)
	}
	rfi, err := os.Stat(rawDir)
	if err != nil {
		t.Fatal(err)
	}
	if !rfi.ModTime().Equal(rawTime) {
		t.Fatalf("raw dir mtime=%v want %v", rfi.ModTime(), rawTime)
	}

	if _, err := os.Stat(logB); !os.IsNotExist(err) {
		t.Fatalf("residual logB not removed: %v", err)
	}
	if got := btReadGzip(t, logB+".gz"); got != "already compressed content\n" {
		t.Fatalf("dup-valid gz content=%q", got)
	}
	if _, err := os.Stat(logC); !os.IsNotExist(err) {
		t.Fatalf("logC not removed: %v", err)
	}
	if got := btReadGzip(t, logC+".gz"); got != "recompress content\n" {
		t.Fatalf("dup-corrupt gz content=%q", got)
	}
}

func TestStampLandedIdempotentSkipsExistingMerged(t *testing.T) {
	home := btSetupHome(t)
	repo := btSetupRepo(t)
	btMkTopic(t, home, "main1", "claude", "s-main", repo)
	already := btMkTopic(t, home, "main1.b1-already", "claude", "s-a", repo)
	fresh := btMkTopic(t, home, "main1.b2-fresh", "claude", "s-b", repo)
	btWrite(t, filepath.Join(already, "parent"), "main1\n")
	btWrite(t, filepath.Join(fresh, "parent"), "main1\n")
	btWrite(t, filepath.Join(already, "merged"), "2026-01-01 00:00:00 CST\n")
	if err := store.StateWrite(already, "waiting", 0, "", "保留原状态"); err != nil {
		t.Fatal(err)
	}
	statePath := filepath.Join(already, "state.json")
	past := time.Now().Add(-2 * time.Hour).Truncate(time.Second)
	if err := os.Chtimes(statePath, past, past); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(statePath)
	if err != nil {
		t.Fatal(err)
	}

	a, _, _ := btNewApp(t, "")
	stampLandedBranches(a, []string{"main1.b1-already", "main1.b2-fresh"})

	after, err := os.ReadFile(statePath)
	if err != nil {
		t.Fatal(err)
	}
	if string(after) != string(before) {
		t.Fatalf("existing merged branch state rewritten: %s", after)
	}
	if fi, err := os.Stat(statePath); err != nil || !fi.ModTime().Equal(past) {
		t.Fatalf("existing merged branch state mtime changed: fi=%v err=%v", fi, err)
	}
	if !brFileExists(filepath.Join(fresh, "merged")) {
		t.Fatal("fresh landed branch missing merged marker")
	}
	if st := store.StateRead(fresh); st == nil || st.Status != "merged" {
		t.Fatalf("fresh landed branch state=%+v", st)
	}
}

func TestGCHealsDeadLockAndLocklessZombieRunningAndResidue(t *testing.T) {
	home := btSetupHome(t)
	repo := btSetupRepo(t)

	// 1. Topic with dead lock + running state.json
	deadDir := btMkTopic(t, home, "dead-lock-topic", "claude", "s-dead", repo)
	if err := store.StateWrite(deadDir, "running", 0, "dead lock task", ""); err != nil {
		t.Fatal(err)
	}
	deadLock := filepath.Join(deadDir, "lock")
	if err := os.MkdirAll(deadLock, 0o755); err != nil {
		t.Fatal(err)
	}
	btWrite(t, filepath.Join(deadLock, "pid"), "999999\n")

	// 2. Lockless zombie running topic (>1m old)
	zombieDir := btMkTopic(t, home, "zombie-running-topic", "agy", "s-zombie", repo)
	if err := store.StateWrite(zombieDir, "running", 0, "zombie task", ""); err != nil {
		t.Fatal(err)
	}
	past := time.Now().Add(-5 * time.Minute)
	_ = os.Chtimes(filepath.Join(zombieDir, "state.json"), past, past)

	// 3. Auxiliary residue: empty worktrees repo shell, deleted-topic guard, live-topic guard, legacy res/*.guard
	emptyWT := filepath.Join(home, "worktrees", "repo-empty-shell")
	if err := os.MkdirAll(emptyWT, 0o755); err != nil {
		t.Fatal(err)
	}
	orphanGuard := filepath.Join(home, ".guards", "topic-deleted-gone-lock.guard")
	keepGuard := filepath.Join(home, ".guards", "topic-zombie-running-topic-lock.guard")
	legacyResGuard := filepath.Join(home, "res", "deploy.guard")
	btWrite(t, orphanGuard, "")
	btWrite(t, keepGuard, "")
	btWrite(t, legacyResGuard, "")

	// Dry-run reports all items without mutating.
	a, out, errb := btNewApp(t, "")
	if rc := a.cmdGC(nil); rc != 0 {
		t.Fatalf("gc dry-run rc=%d out=%q err=%q", rc, out.String(), errb.String())
	}
	for _, want := range []string{
		"残留锁（可删）",
		"假活运行态（可修复）：zombie-running-topic",
		"空 worktree 壳目录（可删）",
		"孤立守卫文件（可删）",
		"旧版资源守卫（可删）",
		"加 --yes",
	} {
		if !strings.Contains(out.String(), want) {
			t.Fatalf("dry-run missing %q:\n%s", want, out.String())
		}
	}
	if st := store.StateRead(zombieDir); st == nil || st.Status != "running" {
		t.Fatalf("dry-run mutated zombie state: %+v", st)
	}

	// Apply (--yes) heals both running topics and cleans residue while keeping existing topic's guard.
	drySummary := ""
	for _, ln := range strings.Split(out.String(), "\n") {
		if strings.HasPrefix(ln, "汇总：") {
			drySummary = strings.Replace(ln, "（可删）", "（已删）", 1)
		}
	}
	a, out, errb = btNewApp(t, "")
	if rc := a.cmdGC([]string{"--yes"}); rc != 0 {
		t.Fatalf("gc --yes rc=%d out=%q err=%q", rc, out.String(), errb.String())
	}
	applySummary := ""
	for _, ln := range strings.Split(out.String(), "\n") {
		if strings.HasPrefix(ln, "汇总：") {
			applySummary = ln
		}
	}
	if drySummary == "" || drySummary != applySummary {
		t.Fatalf("gc dry-run vs --yes summary mismatch:\ndry=%q\napply=%q", drySummary, applySummary)
	}
	if st := store.StateRead(deadDir); st == nil || st.Status != "interrupted" {
		t.Fatalf("dead-locked topic state not healed: %+v", st)
	}
	if st := store.StateRead(zombieDir); st == nil || st.Status != "interrupted" {
		t.Fatalf("lockless zombie state not healed: %+v", st)
	}
	for _, gone := range []string{emptyWT, orphanGuard, legacyResGuard} {
		if _, err := os.Stat(gone); !os.IsNotExist(err) {
			t.Fatalf("expected %s removed, stat err=%v", gone, err)
		}
	}
	if _, err := os.Stat(keepGuard); err != nil {
		t.Fatalf("existing topic guard must be preserved: %v", err)
	}
}

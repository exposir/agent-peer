package cmd

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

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

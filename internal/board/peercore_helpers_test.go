package board

import (
	"os"
	"path/filepath"
	"testing"
)

func TestReadUnreadRepliesFilteringAndReadOnlyGuarantee(t *testing.T) {
	// Empty dir without board.db must remain untouched (zero file creation).
	emptyDir := t.TempDir()
	posts, seq, err := ReadUnreadReplies(emptyDir, "root.b1-dev", "dev", 0)
	if err != nil || len(posts) != 0 || seq != 0 {
		t.Fatalf("empty ReadUnreadReplies = (%v,%d,%v)", posts, seq, err)
	}
	if _, err := os.Stat(filepath.Join(emptyDir, "board.db")); !os.IsNotExist(err) {
		t.Fatalf("ReadUnreadReplies must not create board.db")
	}

	dir := t.TempDir()
	pDev, err := AppendPost(dir, "root.b1-dev", "root.b1-dev", "finding", "api ready", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	pOther, err := AppendPost(dir, "root.b3-qa", "root.b3-qa", "finding", "qa note", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	// Self-reply must be ignored.
	if _, err := AppendPost(dir, "root.b1-dev", "root.b1-dev", "note", "self followup", &pDev.Seq, nil); err != nil {
		t.Fatal(err)
	}
	// Reply to someone else must be ignored.
	if _, err := AppendPost(dir, "root.b2-rev", "root.b2-rev", "critique", "for qa only", &pOther.Seq, nil); err != nil {
		t.Fatal(err)
	}
	// Direct reply to dev's post must match.
	pReply, err := AppendPost(dir, "root.b2-rev", "root.b2-rev", "critique", "fix error code", &pDev.Seq, nil)
	if err != nil {
		t.Fatal(err)
	}
	// Case-insensitive @tag mention must match.
	pMention, err := AppendPost(dir, "root.b3-qa", "root.b3-qa", "question", "hey @DEV please check", nil, nil)
	if err != nil {
		t.Fatal(err)
	}

	got, nextSeq, err := ReadUnreadReplies(dir, "root.b1-dev", "dev", pDev.Seq)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].Seq != pReply.Seq || got[1].Seq != pMention.Seq {
		t.Fatalf("unexpected matched replies: %+v", got)
	}
	if nextSeq != pMention.Seq {
		t.Fatalf("nextSeq = %d, want %d", nextSeq, pMention.Seq)
	}

	// Advancing sinceSeq to nextSeq yields zero unread.
	got2, _, err := ReadUnreadReplies(dir, "root.b1-dev", "dev", nextSeq)
	if err != nil || len(got2) != 0 {
		t.Fatalf("expected 0 unread after cursor advance, got %+v err=%v", got2, err)
	}
}

func TestFailUnsatisfiableTasksTransitivePropagation(t *testing.T) {
	// Missing board.db is a clean no-op without creating files.
	emptyDir := t.TempDir()
	if n, err := FailUnsatisfiableTasks(emptyDir, "root"); err != nil || n != 0 {
		t.Fatalf("empty FailUnsatisfiableTasks = (%d,%v)", n, err)
	}
	if _, err := os.Stat(filepath.Join(emptyDir, "board.db")); !os.IsNotExist(err) {
		t.Fatalf("FailUnsatisfiableTasks must not create board.db when absent")
	}

	dir := t.TempDir()
	t1, err := TaskAdd(dir, "Root Task", "", nil, "", "", "coord", "root", false)
	if err != nil {
		t.Fatal(err)
	}
	t2, err := TaskAddDeps(dir, "Mid Task", "", nil, []int{t1}, "", "", "coord", "root", false)
	if err != nil {
		t.Fatal(err)
	}
	t3, err := TaskAddDeps(dir, "Leaf Task", "", nil, []int{t2}, "", "", "coord", "root", false)
	if err != nil {
		t.Fatal(err)
	}
	t4, err := TaskAdd(dir, "Independent Task", "", nil, "", "", "coord", "root", false)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := TaskClaim(dir, "w1", "root", &t1); err != nil {
		t.Fatal(err)
	}
	if _, err := TaskUpdate(dir, t1, "refuted", "w1", "impossible spec", "root", dir); err != nil {
		t.Fatal(err)
	}

	n, err := FailUnsatisfiableTasks(dir, "root")
	if err != nil || n != 2 {
		t.Fatalf("FailUnsatisfiableTasks = (%d,%v), want (2,nil)", n, err)
	}
	for _, id := range []int{t2, t3} {
		row, _, _, err := TaskShow(dir, id)
		if err != nil || row.Status != "refuted" {
			t.Fatalf("task #%d expected refuted, got %+v err=%v", id, row, err)
		}
	}
	row4, _, _, err := TaskShow(dir, t4)
	if err != nil || row4.Status != "open" {
		t.Fatalf("independent task #%d should stay open, got %+v err=%v", t4, row4, err)
	}
	// Second invocation is idempotent.
	if n2, err := FailUnsatisfiableTasks(dir, "root"); err != nil || n2 != 0 {
		t.Fatalf("second FailUnsatisfiableTasks = (%d,%v), want (0,nil)", n2, err)
	}
}

package board

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func boardDirNames(ents []os.DirEntry) []string {
	names := make([]string, 0, len(ents))
	for _, e := range ents {
		names = append(names, e.Name())
	}
	return names
}

func TestBoardReadOnlyCommandsZeroWriteSideEffects(t *testing.T) {
	// Missing board.db with board.jsonl: Read parses jsonl in memory; no db or sidecar created.
	noDB := filepath.Join(t.TempDir(), "nodb")
	if err := os.MkdirAll(noDB, 0o755); err != nil {
		t.Fatal(err)
	}
	legacy := `{"seq": 5, "time": "2026-01-01T00:00:00+08:00", "from": "old", "topic": "nodb", "kind": "decision", "text": "hello <world>"}
{"from": "auto", "body": "no seq"}
`
	if err := os.WriteFile(filepath.Join(noDB, "board.jsonl"), []byte(legacy), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := Read(noDB, ReadOpts{})
	if err != nil || len(res.Entries) != 2 || res.Head != 6 || res.Entries[0].Seq != 5 || res.Entries[1].Seq != 6 {
		t.Fatalf("readonly jsonl read bad: %+v err=%v", res, err)
	}
	resK, err := Read(noDB, ReadOpts{Kind: "decision", Compact: true})
	if err != nil || len(resK.Entries) != 1 || resK.Entries[0].Body != "hello <world>" {
		t.Fatalf("readonly jsonl filter bad: %+v err=%v", resK, err)
	}
	counts, tasks, err := TaskList(noDB, "", nil, "")
	if err != nil || tasks != nil || counts["open"] != 0 {
		t.Fatalf("readonly task list bad: counts=%v tasks=%v err=%v", counts, tasks, err)
	}
	if _, _, _, err := TaskShow(noDB, 1); err == nil || !strings.Contains(err.Error(), "不存在") {
		t.Fatalf("readonly task show bad: %v", err)
	}
	if _, err := os.Stat(filepath.Join(noDB, "board.db")); !os.IsNotExist(err) {
		t.Fatalf("readonly path created board.db: %v", err)
	}
	ents, err := os.ReadDir(noDB)
	if err != nil || len(ents) != 1 || ents[0].Name() != "board.jsonl" {
		t.Fatalf("readonly path created extra files: %v err=%v", boardDirNames(ents), err)
	}

	// Empty directory without board.db or board.jsonl: nothing is created.
	empty := filepath.Join(t.TempDir(), "empty")
	if err := os.MkdirAll(empty, 0o755); err != nil {
		t.Fatal(err)
	}
	if res, err := Read(empty, ReadOpts{}); err != nil || res.Entries != nil {
		t.Fatalf("empty read bad: %+v err=%v", res, err)
	}
	if _, tasks, err := TaskList(empty, "", nil, ""); err != nil || tasks != nil {
		t.Fatalf("empty task list bad: tasks=%v err=%v", tasks, err)
	}
	if _, _, _, err := TaskShow(empty, 7); err == nil {
		t.Fatal("empty task show should fail with not-found")
	}
	if ents, err := os.ReadDir(empty); err != nil || len(ents) != 0 {
		t.Fatalf("empty readonly path created files: %v err=%v", boardDirNames(ents), err)
	}

	// Existing idle board.db: Read/TaskList/TaskShow leave topic dir and board.db mtimes untouched.
	live := filepath.Join(t.TempDir(), "live")
	if _, err := AppendPost(live, "alice", "", "decision", "seed", nil, nil); err != nil {
		t.Fatal(err)
	}
	tid, err := TaskAdd(live, "task one", "body", nil, "", "", "coord", "", true)
	if err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(live, "board.db")
	past := time.Now().Add(-2 * time.Hour).Truncate(time.Second)
	if err := os.Chtimes(dbPath, past, past); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(live, past, past); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadDir(live)
	if err != nil {
		t.Fatal(err)
	}
	res, err = Read(live, ReadOpts{})
	if err != nil || len(res.Entries) != 1 || res.Entries[0].Body != "seed" {
		t.Fatalf("live read bad: %+v err=%v", res, err)
	}
	counts, tasks, err = TaskList(live, "", nil, "")
	if err != nil || len(tasks) != 1 || counts["open"] != 1 {
		t.Fatalf("live task list bad: counts=%v tasks=%v err=%v", counts, tasks, err)
	}
	task, children, posts, err := TaskShow(live, tid)
	if err != nil || task.ID != tid || len(children) != 0 || len(posts) != 0 {
		t.Fatalf("live task show bad: task=%+v err=%v", task, err)
	}
	if fi, err := os.Stat(dbPath); err != nil || !fi.ModTime().Equal(past) {
		t.Fatalf("board.db mtime changed: fi=%v err=%v want=%v", fi, err, past)
	}
	if fi, err := os.Stat(live); err != nil || !fi.ModTime().Equal(past) {
		t.Fatalf("topic dir mtime changed: fi=%v err=%v want=%v", fi, err, past)
	}
	after, err := os.ReadDir(live)
	if err != nil || len(after) != len(before) {
		t.Fatalf("readonly commands changed topic dir entries: before=%v after=%v err=%v", boardDirNames(before), boardDirNames(after), err)
	}
}

func TestFailUnsatisfiableTasksDoesNotBlockOnConcurrentWriteLock(t *testing.T) {
	dir := t.TempDir()
	if _, err := TaskAdd(dir, "Independent open task", "", nil, "", "", "coord", "root", true); err != nil {
		t.Fatal(err)
	}
	blocker, err := sql.Open("sqlite", filepath.Join(dir, "board.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer blocker.Close()
	conn, err := blocker.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err := conn.ExecContext(context.Background(), "BEGIN IMMEDIATE"); err != nil {
		t.Fatal(err)
	}
	defer conn.ExecContext(context.Background(), "ROLLBACK")

	t0 := time.Now()
	n, err := FailUnsatisfiableTasks(dir, "root")
	elapsed := time.Since(t0)
	if err != nil || n != 0 {
		t.Fatalf("FailUnsatisfiableTasks = (%d,%v), want (0,nil)", n, err)
	}
	if elapsed > 2*time.Second {
		t.Fatalf("FailUnsatisfiableTasks blocked under foreign write lock for %v", elapsed)
	}
}

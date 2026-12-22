package board

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestLongPostAndMirror(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "topic-a")
	var lines []string
	lines = append(lines, "定理证明：")
	for i := 1; i <= 120; i++ {
		lines = append(lines, strings.Repeat("Step x^2+y^2=z^2 ", 3))
	}
	lines = append(lines, "QED_END_MARKER")
	body := strings.Join(lines, "\n")
	p, err := AppendPost(dir, "alice", "", "lemma", "\n"+body+"\n", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if p.Seq != 1 || p.Topic != "topic-a" || p.Kind != "lemma" || p.Body != body {
		t.Fatalf("unexpected post: %+v", p)
	}
	res, err := Read(dir, ReadOpts{Seq: p.Seq})
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Entries) != 1 || res.Entries[0].Body != body || res.Head != 1 {
		t.Fatalf("read lost body: %+v", res)
	}
	out := FormatRead(res, ReadOpts{})
	if !strings.Contains(out, "QED_END_MARKER") || strings.Count(out, "\n") < 100 {
		t.Fatalf("full read truncated: %q", out[:min(200, len(out))])
	}
	compact := FormatRead(res, ReadOpts{Compact: true})
	if strings.Count(compact, "\n") > 3 || !strings.Contains(compact, "(lemma)") {
		t.Fatalf("compact read bad: %q", compact)
	}
	// mirror line checks
	raw, err := os.ReadFile(filepath.Join(dir, "board.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSpace(string(raw))), &m); err != nil {
		t.Fatal(err)
	}
	if m["from"] != "alice" || len([]rune(m["text"].(string))) != 1200 || int(m["full_len"].(float64)) != len([]rune(body)) {
		t.Fatalf("mirror mismatch: %v", m)
	}
	if _, ok := m["reply_to"]; ok {
		t.Fatalf("nil reply_to should be omitted")
	}
}

func TestLegacyJSONLImport(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "legacy")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	legacy := `{"seq": 5, "time": "2026-01-01T00:00:00+08:00", "from": "old", "topic": "legacy", "kind": "decision", "text": "hello <world>"}
{"from": "auto", "body": "no seq"}
garbage
`
	if err := os.WriteFile(filepath.Join(dir, "board.jsonl"), []byte(legacy), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := Read(dir, ReadOpts{})
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Entries) != 2 || res.Entries[0].Seq != 5 || res.Entries[0].Body != "hello <world>" {
		t.Fatalf("legacy import bad: %+v", res.Entries)
	}
	if res.Entries[1].Seq != 6 || res.Entries[1].Body != "no seq" || res.Entries[1].Author != "auto" {
		t.Fatalf("second legacy row bad: %+v", res.Entries[1])
	}
	p, err := AppendPost(dir, "new", "", "post", "next", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if p.Seq != 7 {
		t.Fatalf("sqlite_sequence not synced: seq=%d", p.Seq)
	}
}

func TestLegacyTasksMigration(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "mig")
	h, err := openHandle(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	_, err = h.conn.ExecContext(context.Background(), `CREATE TABLE tasks (
		id INTEGER PRIMARY KEY AUTOINCREMENT, parent_id INTEGER, title TEXT NOT NULL,
		body TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open', owner TEXT NOT NULL DEFAULT '',
		result TEXT NOT NULL DEFAULT '', verify_cmd TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.conn.ExecContext(context.Background(), `INSERT INTO tasks(title, created_at, updated_at) VALUES('old task','t','t')`); err != nil {
		t.Fatal(err)
	}
	if err := ensureSchema(h); err != nil {
		t.Fatal(err)
	}
	counts, tasks, err := TaskList(dir, "", nil, "")
	if err != nil || len(tasks) != 1 || counts["open"] != 1 || tasks[0].VerifyCWD != "" {
		t.Fatalf("migration failed: %v %+v %+v", err, counts, tasks)
	}
}

func TestConcurrentPostAndClaimStorm(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "storm")
	for i := 0; i < 10; i++ {
		if _, err := TaskAdd(dir, "task "+string(rune('A'+i)), "", nil, "", "", "coord", "", true); err != nil {
			t.Fatal(err)
		}
	}
	var pwg sync.WaitGroup
	perr := make(chan error, 50)
	for i := 0; i < 50; i++ {
		pwg.Add(1)
		go func(i int) {
			defer pwg.Done()
			if _, err := AppendPost(dir, "w", "", "idea", "并发帖 "+string(rune('0'+i%10)), nil, nil); err != nil {
				perr <- err
			}
		}(i)
	}
	pwg.Wait()
	close(perr)
	for err := range perr {
		t.Fatalf("concurrent post err: %v", err)
	}
	res, err := Read(dir, ReadOpts{Kind: "idea"})
	if err != nil || len(res.Entries) != 50 {
		t.Fatalf("lost posts: n=%d err=%v", len(res.Entries), err)
	}

	var cwg sync.WaitGroup
	okN := 0
	var mu sync.Mutex
	seen := map[int]bool{}
	for i := 0; i < 30; i++ {
		cwg.Add(1)
		go func(i int) {
			defer cwg.Done()
			task, err := TaskClaim(dir, "claimer", "", nil)
			if err == nil {
				mu.Lock()
				okN++
				seen[task.ID] = true
				mu.Unlock()
			} else if !errors.Is(err, ErrConflict) {
				t.Errorf("claim unexpected err: %v", err)
			}
		}(i)
	}
	cwg.Wait()
	if okN != 10 || len(seen) != 10 {
		t.Fatalf("claim storm: ok=%d uniq=%d", okN, len(seen))
	}
	_, tasks, err := TaskList(dir, "claimed", nil, "")
	if err != nil || len(tasks) != 10 {
		t.Fatalf("claimed tasks: n=%d err=%v", len(tasks), err)
	}
}

func TestVerifyGateAndTOCTOU(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "verify")
	real := t.TempDir()
	fake := t.TempDir()
	_ = os.WriteFile(filepath.Join(fake, "pass.flag"), []byte("x"), 0o644)
	tid, err := TaskAdd(dir, "gate task", "body", nil, "test -f pass.flag && echo GATE_OK", real, "coord", "", true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := TaskClaim(dir, "worker", "", &tid); err != nil {
		t.Fatal(err)
	}
	if _, err := TaskUpdate(dir, tid, "done", "worker", "fake dir", "", fake); !errors.Is(err, ErrVerifyFailed) {
		t.Fatalf("expected verify fail, got %v", err)
	}
	if _, tasks, _ := TaskList(dir, "claimed", nil, ""); len(tasks) != 1 || tasks[0].ID != tid {
		t.Fatalf("task should remain claimed: %+v", tasks)
	}
	posts, err := Read(dir, ReadOpts{Kind: "verify", TaskID: tid})
	if err != nil || len(posts.Entries) != 1 || !strings.Contains(posts.Entries[0].Body, "FAIL") {
		t.Fatalf("verify fail post missing: %+v err=%v", posts.Entries, err)
	}
	_ = os.WriteFile(filepath.Join(real, "pass.flag"), []byte("x"), 0o644)
	upd, err := TaskUpdate(dir, tid, "done", "worker", "已补齐产物", "", fake)
	if err != nil || upd.Status != "proved" || upd.Result != "已补齐产物" {
		t.Fatalf("verify pass failed: %+v err=%v", upd, err)
	}
	allPosts, _ := Read(dir, ReadOpts{TaskID: tid})
	foundPass := false
	for _, p := range allPosts.Entries {
		if strings.Contains(p.Body, "verify PASS") {
			foundPass = true
		}
	}
	if !foundPass {
		t.Fatalf("verify PASS post missing: %+v", allPosts.Entries)
	}

	// TOCTOU: done verifies while refute lands first.
	tr, err := TaskAdd(dir, "toctou", "", nil, "sleep 1 && echo OK", real, "coord", "", true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := TaskClaim(dir, "slow", "", &tr); err != nil {
		t.Fatal(err)
	}
	doneErr := make(chan error, 1)
	go func() {
		_, e := TaskUpdate(dir, tr, "done", "slow", "late", "", real)
		doneErr <- e
	}()
	time.Sleep(250 * time.Millisecond)
	if _, err := TaskUpdate(dir, tr, "refuted", "critic", "found counterexample", "", real); err != nil {
		t.Fatalf("refute failed: %v", err)
	}
	if err := <-doneErr; !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict, got %v", err)
	}
	_, tasks, _ := TaskList(dir, "refuted", nil, "")
	if len(tasks) != 1 || tasks[0].ID != tr {
		t.Fatalf("task should be refuted: %+v", tasks)
	}
}

func TestTaskSplitShowStats(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "stats")
	items, err := ParseSplitInput(nil, "@子题A\n说明A\n@子题B\n说明B")
	if err != nil || len(items) != 2 || items[0].Title != "子题A" || items[0].Body != "说明A" {
		t.Fatalf("parse split bad: %+v err=%v", items, err)
	}
	pid, err := TaskAdd(dir, "parent", "pbody", nil, "", "", "coord", "", false)
	if err != nil {
		t.Fatal(err)
	}
	id1, _ := TaskAdd(dir, "other", "", nil, "", "", "coord", "", true)
	if _, err := TaskUpdate(dir, id1, "open", "x", "", "", ""); err != nil {
		t.Fatal(err)
	}
	subs, err := ParseSplitInput([]string{"子情况 1|n 为偶数", "子情况 2|n 为奇数"}, "")
	if err != nil || len(subs) != 2 {
		t.Fatal(err)
	}
	ids, err := TaskSplit(dir, pid, subs, "coord", "")
	if err != nil || len(ids) != 2 {
		t.Fatalf("split: %v %v", ids, err)
	}
	if _, err := TaskUpdate(dir, ids[0], "proved", "w", "even proved", "", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := TaskUpdate(dir, ids[1], "refuted", "w", "odd counter", "", ""); err != nil {
		t.Fatal(err)
	}
	task, children, posts, err := TaskShow(dir, pid)
	if err != nil || task.Status != "split" || len(children) != 2 || len(posts) == 0 {
		t.Fatalf("show: %+v %+v %d %v", task, children, len(posts), err)
	}
	if s := FormatTaskShow(task, children, posts); !strings.Contains(s, "## 子任务") || !strings.Contains(s, "## 关联板帖") {
		t.Fatalf("show format: %q", s)
	}
	// tasks.json mirror
	raw, err := os.ReadFile(filepath.Join(dir, "tasks.json"))
	if err != nil {
		t.Fatal(err)
	}
	var mirror struct {
		Topic  string         `json:"topic"`
		Counts map[string]int `json:"counts"`
		Total  int            `json:"total"`
		Tasks  []Task         `json:"tasks"`
	}
	if err := json.Unmarshal(raw, &mirror); err != nil {
		t.Fatal(err)
	}
	if mirror.Topic != "stats" || mirror.Total != 4 || mirror.Counts["proved"] != 1 || mirror.Counts["refuted"] != 1 || mirror.Counts["split"] != 1 {
		t.Fatalf("tasks.json bad: %s", raw)
	}
	// stats before converge
	st, err := GetStats(dir, 0)
	if err != nil || st.Head == 0 || st.Converged {
		t.Fatalf("stats pre converge: %+v err=%v", st, err)
	}
	conv, err := AppendPost(dir, "b1", "", "converge", "FINAL_PROOF_OK", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	st0, _ := GetStats(dir, 0)
	if !st0.Converged || st0.ConvergeSeq == nil || *st0.ConvergeSeq != conv.Seq {
		t.Fatalf("stats converge: %+v", st0)
	}
	stSince, _ := GetStats(dir, conv.Seq)
	if stSince.Converged || stSince.Head != conv.Seq {
		t.Fatalf("stats since: %+v", stSince)
	}
	// task list formatting
	counts, list, err := TaskList(dir, "", nil, "")
	if err != nil || len(list) != 4 {
		t.Fatalf("list: %v %d", err, len(list))
	}
	tl := FormatTaskList("stats", counts, list)
	if !strings.Contains(tl, "T#1 [split]") || !strings.Contains(tl, "T#3 [proved]") {
		t.Fatalf("task list format: %s", tl)
	}
}

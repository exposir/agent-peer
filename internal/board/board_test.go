package board

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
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

func TestTaskDAGDependenciesAndRefuteBlocking(t *testing.T) {
	dir := t.TempDir()
	// Diamond DAG: T1 -> {T2, T3} -> T4
	t1, err := TaskAddDeps(dir, "API 契约设计", "定义接口", nil, nil, "", "", "lead", "dag", false)
	if err != nil {
		t.Fatal(err)
	}
	t2, err := TaskAddDeps(dir, "后端实现", "实现路由", nil, []int{t1}, "", "", "lead", "dag", false)
	if err != nil {
		t.Fatal(err)
	}
	t3, err := TaskAddDeps(dir, "前端实现", "接入 UI", nil, []int{t1}, "", "", "lead", "dag", false)
	if err != nil {
		t.Fatal(err)
	}
	t4, err := TaskAddDeps(dir, "端到端联调验收", "跑通全链路", nil, []int{t2, t3}, "", "", "lead", "dag", false)
	if err != nil {
		t.Fatal(err)
	}

	// Nonexistent dependency rejected
	if _, err := TaskAddDeps(dir, "无效依赖", "", nil, []int{999}, "", "", "lead", "dag", false); err == nil {
		t.Fatalf("expected error for missing dependency #999")
	}

	// Explicit claim of blocked T2 or T4 must fail with ErrConflict
	if _, err := TaskClaim(dir, "w2", "dag", &t2); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict claiming blocked T2, got %v", err)
	}
	if _, err := TaskClaim(dir, "w4", "dag", &t4); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict claiming blocked T4, got %v", err)
	}

	// Auto-claim picks ONLY T1; second auto-claim blocks while T1 is claimed
	c1, err := TaskClaim(dir, "w1", "dag", nil)
	if err != nil || c1.ID != t1 {
		t.Fatalf("first auto-claim got %+v err=%v, want T#%d", c1, err, t1)
	}
	if _, err := TaskClaim(dir, "w2", "dag", nil); !errors.Is(err, ErrConflict) {
		t.Fatalf("second auto-claim should be blocked while T1 unproved, got %v", err)
	}

	// Proving T1 unlocks T2 and T3 in parallel, while T4 stays blocked
	if _, err := TaskUpdate(dir, t1, "proved", "w1", "契约冻结", "dag", ""); err != nil {
		t.Fatal(err)
	}
	c2, err := TaskClaim(dir, "w2", "dag", nil)
	if err != nil || c2.ID != t2 {
		t.Fatalf("expected T2 unlocked, got %+v err=%v", c2, err)
	}
	c3, err := TaskClaim(dir, "w3", "dag", nil)
	if err != nil || c3.ID != t3 {
		t.Fatalf("expected T3 unlocked, got %+v err=%v", c3, err)
	}
	if _, err := TaskClaim(dir, "w4", "dag", nil); !errors.Is(err, ErrConflict) {
		t.Fatalf("T4 must stay blocked while T2/T3 claimed, got %v", err)
	}

	// T3 proved + T2 refuted -> T4 must STILL stay blocked!
	if _, err := TaskUpdate(dir, t3, "proved", "w3", "前端完成", "dag", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := TaskUpdate(dir, t2, "refuted", "w2", "发现鉴权漏洞", "dag", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := TaskClaim(dir, "w4", "dag", nil); !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "等待前置依赖") {
		t.Fatalf("T4 should remain blocked when T2 refuted, got %v", err)
	}

	// Reopen & prove T2 -> T4 unlocks cleanly
	if _, err := TaskUpdate(dir, t2, "open", "", "重新修复", "dag", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := TaskClaim(dir, "w2", "dag", &t2); err != nil {
		t.Fatal(err)
	}
	if _, err := TaskUpdate(dir, t2, "proved", "w2", "漏洞已修", "dag", ""); err != nil {
		t.Fatal(err)
	}
	c4, err := TaskClaim(dir, "w4", "dag", nil)
	if err != nil || c4.ID != t4 {
		t.Fatalf("expected T4 unlocked after T2+T3 proved, got %+v err=%v", c4, err)
	}
	if len(c4.DependsOn) != 2 || c4.DependsOn[0] != t2 || c4.DependsOn[1] != t3 {
		t.Fatalf("unexpected T4 DependsOn: %+v", c4.DependsOn)
	}

	// Verify tasks.json mirror and FormatTaskList preserve DAG dependencies
	counts, list, err := TaskList(dir, "", nil, "")
	if err != nil {
		t.Fatal(err)
	}
	tl := FormatTaskList("dag", counts, list)
	if !strings.Contains(tl, "after=#2,#3") {
		t.Fatalf("expected after=#2,#3 in task list:\n%s", tl)
	}
	mirrorRaw, err := os.ReadFile(filepath.Join(dir, "tasks.json"))
	if err != nil || !strings.Contains(string(mirrorRaw), `"depends_on"`) {
		t.Fatalf("tasks.json mirror missing depends_on: err=%v body=%s", err, string(mirrorRaw))
	}
}

func TestOpenBoardSchemaVersionFastPathAndUpgrade(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "fast")
	if _, err := AppendPost(dir, "a", "", "post", "hello", nil, nil); err != nil {
		t.Fatal(err)
	}
	h, err := openHandle(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	var ver int
	if err := h.conn.QueryRowContext(context.Background(), "PRAGMA user_version").Scan(&ver); err != nil {
		t.Fatal(err)
	}
	if ver != boardSchemaVersion {
		t.Fatalf("user_version=%d want %d", ver, boardSchemaVersion)
	}

	// Hold a write lock on a second connection. The fast path must only read
	// PRAGMA user_version and must never block on BEGIN IMMEDIATE.
	raw, err := sql.Open("sqlite", filepath.Join(dir, "board.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	raw.SetMaxOpenConns(1)
	lockConn, err := raw.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer lockConn.Close()
	if _, err := lockConn.ExecContext(context.Background(), "BEGIN IMMEDIATE"); err != nil {
		t.Fatal(err)
	}
	defer lockConn.ExecContext(context.Background(), "ROLLBACK")

	done := make(chan error, 1)
	go func() {
		hh, err := openBoard(dir)
		if err == nil {
			hh.Close()
		}
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("openBoard fast path failed: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("openBoard blocked on schema transaction despite user_version fast path")
	}

	// Legacy DB (user_version=0) upgrades in place and preserves existing posts.
	if _, err := lockConn.ExecContext(context.Background(), "ROLLBACK"); err != nil {
		t.Fatal(err)
	}
	if _, err := h.conn.ExecContext(context.Background(), "PRAGMA user_version = 0"); err != nil {
		t.Fatal(err)
	}
	hh, err := openBoard(dir)
	if err != nil {
		t.Fatal(err)
	}
	hh.Close()
	if err := h.conn.QueryRowContext(context.Background(), "PRAGMA user_version").Scan(&ver); err != nil {
		t.Fatal(err)
	}
	if ver != boardSchemaVersion {
		t.Fatalf("upgraded user_version=%d want %d", ver, boardSchemaVersion)
	}
	if res, err := Read(dir, ReadOpts{}); err != nil || len(res.Entries) != 1 || res.Entries[0].Body != "hello" {
		t.Fatalf("posts lost after schema upgrade: %+v err=%v", res.Entries, err)
	}
}

func TestVerifyCommandTimeoutReapsProcessGroup(t *testing.T) {
	old := verifyTimeout
	verifyTimeout = 400 * time.Millisecond
	t.Cleanup(func() { verifyTimeout = old })

	dir := filepath.Join(t.TempDir(), "vtimeout")
	work := t.TempDir()
	pidFile := filepath.Join(work, "child.pid")
	cmd := fmt.Sprintf("sleep 30 & echo $! > %q; sleep 30", pidFile)
	tid, err := TaskAdd(dir, "slow verify", "", nil, cmd, work, "coord", "", true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := TaskClaim(dir, "w", "", &tid); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	_, err = TaskUpdate(dir, tid, "done", "w", "x", "", work)
	if !errors.Is(err, ErrVerifyFailed) || !strings.Contains(err.Error(), "超时") {
		t.Fatalf("expected verify timeout failure, got %v", err)
	}
	if elapsed := time.Since(start); elapsed > 5*time.Second {
		t.Fatalf("verify timeout hung for %s", elapsed)
	}
	b, rerr := os.ReadFile(pidFile)
	if rerr != nil {
		t.Fatalf("missing child pid file: %v", rerr)
	}
	cpid, _ := strconv.Atoi(strings.TrimSpace(string(b)))
	deadline := time.Now().Add(2 * time.Second)
	for pidRunning(cpid) && time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
	}
	if pidRunning(cpid) {
		_ = syscall.Kill(cpid, syscall.SIGKILL)
		t.Fatalf("verify background child %d survived process-group timeout", cpid)
	}
}

func pidRunning(pid int) bool {
	if pid <= 0 {
		return false
	}
	return syscall.Kill(pid, 0) == nil
}

func TestTaskSplitUpstreamDependencyReadiness(t *testing.T) {
	dir := t.TempDir()
	root, err := TaskAdd(dir, "upstream split", "", nil, "", "", "lead", "spl", true)
	if err != nil {
		t.Fatal(err)
	}
	down, err := TaskAddDeps(dir, "downstream", "", nil, []int{root}, "", "", "lead", "spl", true)
	if err != nil {
		t.Fatal(err)
	}
	subs, err := TaskSplit(dir, root, []SplitItem{{Title: "a"}, {Title: "b"}, {Title: "c"}}, "lead", "spl")
	if err != nil || len(subs) != 3 {
		t.Fatalf("split: %v %v", subs, err)
	}

	// All children open -> pending.
	if _, err := TaskClaim(dir, "w", "spl", &down); !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "等待 #"+strconv.Itoa(root)) {
		t.Fatalf("expected pending on split upstream, got %v", err)
	}
	// One proved, one refuted, one open -> refuted wins over pending.
	if _, err := TaskClaim(dir, "w", "spl", &subs[0]); err != nil {
		t.Fatal(err)
	}
	if _, err := TaskUpdate(dir, subs[0], "proved", "w", "a ok", "spl", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := TaskClaim(dir, "w", "spl", &subs[1]); err != nil {
		t.Fatal(err)
	}
	if _, err := TaskUpdate(dir, subs[1], "refuted", "w", "b bad", "spl", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := TaskClaim(dir, "w", "spl", &down); !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "前置已驳回 #"+strconv.Itoa(root)) {
		t.Fatalf("expected split upstream classified refuted, got %v", err)
	}
	// Reopen and prove b -> c still open => pending again.
	if _, err := TaskUpdate(dir, subs[1], "open", "", "", "spl", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := TaskClaim(dir, "w", "spl", &subs[1]); err != nil {
		t.Fatal(err)
	}
	if _, err := TaskUpdate(dir, subs[1], "proved", "w", "b fixed", "spl", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := TaskClaim(dir, "w", "spl", &down); !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "等待 #"+strconv.Itoa(root)) {
		t.Fatalf("expected pending while c open, got %v", err)
	}
	// Prove c -> all children proved => downstream unlocks.
	if _, err := TaskClaim(dir, "w", "spl", &subs[2]); err != nil {
		t.Fatal(err)
	}
	if _, err := TaskUpdate(dir, subs[2], "proved", "w", "c ok", "spl", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := TaskClaim(dir, "w", "spl", &down); err != nil {
		t.Fatalf("downstream should unlock after all split children proved: %v", err)
	}

	// Nested split: grandchild readiness bubbles up to top-level dependency.
	top, err := TaskAdd(dir, "nested top", "", nil, "", "", "lead", "spl", true)
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := TaskAddDeps(dir, "nested leaf", "", nil, []int{top}, "", "", "lead", "spl", true)
	if err != nil {
		t.Fatal(err)
	}
	mids, err := TaskSplit(dir, top, []SplitItem{{Title: "m1"}, {Title: "m2"}}, "lead", "spl")
	if err != nil {
		t.Fatal(err)
	}
	grands, err := TaskSplit(dir, mids[0], []SplitItem{{Title: "g1"}, {Title: "g2"}}, "lead", "spl")
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []int{mids[1], grands[0], grands[1]} {
		if _, err := TaskClaim(dir, "w", "spl", &id); err != nil {
			t.Fatalf("claim %d: %v", id, err)
		}
		if _, err := TaskUpdate(dir, id, "proved", "w", "ok", "spl", ""); err != nil {
			t.Fatalf("prove %d: %v", id, err)
		}
	}
	if _, err := TaskClaim(dir, "w", "spl", &leaf); err != nil {
		t.Fatalf("nested split upstream should be ready: %v", err)
	}

	// Split task with zero children stays pending.
	empty, err := TaskAdd(dir, "empty split", "", nil, "", "", "lead", "spl", true)
	if err != nil {
		t.Fatal(err)
	}
	afterEmpty, err := TaskAddDeps(dir, "after empty", "", nil, []int{empty}, "", "", "lead", "spl", true)
	if err != nil {
		t.Fatal(err)
	}
	h, err := openBoard(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.conn.ExecContext(context.Background(), "UPDATE tasks SET status='split' WHERE id=?", empty); err != nil {
		h.Close()
		t.Fatal(err)
	}
	h.Close()
	if _, err := TaskClaim(dir, "w", "spl", &afterEmpty); !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "等待 #"+strconv.Itoa(empty)) {
		t.Fatalf("childless split should stay pending, got %v", err)
	}
}

func TestTaskUpdatedAtUniqueWithinSecond(t *testing.T) {
	dir := t.TempDir()
	id, err := TaskAdd(dir, "ts", "", nil, "", "", "c", "", true)
	if err != nil {
		t.Fatal(err)
	}
	t0, _, _, err := TaskShow(dir, id)
	if err != nil {
		t.Fatal(err)
	}
	claimed, err := TaskClaim(dir, "w", "", &id)
	if err != nil {
		t.Fatal(err)
	}
	if claimed.UpdatedAt == t0.UpdatedAt {
		t.Fatalf("claim updated_at collided with created_at: %q", claimed.UpdatedAt)
	}
	reopened, err := TaskUpdate(dir, id, "open", "", "again", "", "")
	if err != nil {
		t.Fatal(err)
	}
	if reopened.UpdatedAt == claimed.UpdatedAt {
		t.Fatalf("reopen updated_at collided within same second: %q", reopened.UpdatedAt)
	}
	claimed2, err := TaskClaim(dir, "w2", "", &id)
	if err != nil {
		t.Fatal(err)
	}
	if claimed2.UpdatedAt == reopened.UpdatedAt {
		t.Fatalf("second claim updated_at collided: %q", claimed2.UpdatedAt)
	}
	for _, ts := range []string{t0.UpdatedAt, claimed.UpdatedAt, reopened.UpdatedAt, claimed2.UpdatedAt} {
		if _, err := time.Parse(time.RFC3339Nano, ts); err != nil {
			t.Fatalf("updated_at %q is not RFC3339Nano: %v", ts, err)
		}
	}
}

func TestCheckpointWALTruncatesIdleWAL(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "wal")
	if _, err := AppendPost(dir, "a", "", "post", "seed", nil, nil); err != nil {
		t.Fatal(err)
	}
	h, err := openHandle(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	if _, err := h.conn.ExecContext(context.Background(), "INSERT INTO posts(time, author, topic, kind, body) VALUES('t','a','t','post','wal row')"); err != nil {
		t.Fatal(err)
	}
	walPath := filepath.Join(dir, "board.db-wal")
	wi, err := os.Stat(walPath)
	if err != nil || wi.Size() == 0 {
		t.Fatalf("expected non-empty WAL before checkpoint: %v err=%v", wi, err)
	}
	if err := CheckpointWAL(dir); err != nil {
		t.Fatalf("CheckpointWAL: %v", err)
	}
	if wi2, err := os.Stat(walPath); err == nil && wi2.Size() != 0 {
		t.Fatalf("WAL not truncated: %d bytes", wi2.Size())
	}
}

func TestBoardAssigneeAffinityAndPriorityClaim(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "affinity")
	tOpen, err := TaskAddAssigned(dir, "Open pool task", "anyone", nil, nil, "", "", "", "lead", "root", false)
	if err != nil {
		t.Fatal(err)
	}
	tImpl, err := TaskAddAssigned(dir, "Impl task", "write code", nil, nil, "@impl", "", "", "lead", "root", false)
	if err != nil {
		t.Fatal(err)
	}
	tRev, err := TaskAddAssigned(dir, "Review task", "audit", nil, []int{tImpl}, "review", "", "", "lead", "root", false)
	if err != nil {
		t.Fatal(err)
	}

	// Wrong worker cannot claim @impl explicitly.
	if _, err := TaskClaimFor(dir, "root.b2-review", "review", "root", &tImpl); !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "@impl") {
		t.Fatalf("expected conflict for wrong assignee explicit claim, got %v", err)
	}
	// @impl auto-claim MUST prioritize its own assigned task BEFORE earlier unassigned open task.
	gotImpl, err := TaskClaimFor(dir, "root.b1-impl", "impl", "root", nil)
	if err != nil || gotImpl.ID != tImpl || gotImpl.Assignee != "impl" {
		t.Fatalf("expected @impl to prioritize T#%d over open pool T#%d, got %+v err=%v", tImpl, tOpen, gotImpl, err)
	}
	// @review auto-claim gets the unassigned open pool task (since T#review is still blocked on T#impl).
	gotOpen, err := TaskClaimFor(dir, "root.b2-review", "review", "root", nil)
	if err != nil || gotOpen.ID != tOpen {
		t.Fatalf("expected @review to fall back to open pool T#%d, got %+v err=%v", tOpen, gotOpen, err)
	}
	// Prove T#impl -> T#review unlocks ONLY for @review.
	if _, err := TaskUpdate(dir, tImpl, "proved", "root.b1-impl", "done", "root", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := TaskClaimFor(dir, "root.b1-impl", "impl", "root", nil); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected @impl unable to steal @review task, got %v", err)
	}
	gotRev, err := TaskClaimFor(dir, "root.b2-review", "review", "root", nil)
	if err != nil || gotRev.ID != tRev {
		t.Fatalf("expected @review to claim unlocked T#%d, got %+v err=%v", tRev, gotRev, err)
	}
}

func TestBoardReadOnlySafeOnLegacyV1WithoutAssigneeColumn(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "v1legacy")
	h, err := openHandle(dir)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	_, err = h.conn.ExecContext(ctx, `
		CREATE TABLE posts (seq INTEGER PRIMARY KEY AUTOINCREMENT, time TEXT NOT NULL, author TEXT NOT NULL, topic TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'post', reply_to INTEGER, task_id INTEGER, body TEXT NOT NULL);
		CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, parent_id INTEGER, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open', owner TEXT NOT NULL DEFAULT '', result TEXT NOT NULL DEFAULT '', verify_cmd TEXT NOT NULL DEFAULT '', verify_cwd TEXT NOT NULL DEFAULT '', depends_on TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
		INSERT INTO tasks(title, body, status, owner, result, verify_cmd, verify_cwd, depends_on, created_at, updated_at) VALUES('legacy-t1', 'b', 'open', '', '', '', '', '', '2026-01-01', '2026-01-01');
		PRAGMA user_version = 1;
	`)
	h.Close()
	if err != nil {
		t.Fatal(err)
	}

	// Read-only TaskList and TaskShow must succeed cleanly on v1 schema without assignee column.
	counts, list, err := TaskList(dir, "", nil, "")
	if err != nil || counts["open"] != 1 || len(list) != 1 || list[0].Title != "legacy-t1" {
		t.Fatalf("v1 read-only TaskList failed: counts=%v list=%+v err=%v", counts, list, err)
	}
	shown, _, _, err := TaskShow(dir, list[0].ID)
	if err != nil || shown.Title != "legacy-t1" || shown.Assignee != "" {
		t.Fatalf("v1 read-only TaskShow failed: %+v err=%v", shown, err)
	}

	// Write path transparently migrates v1 -> v2 adding assignee column.
	t2, err := TaskAddAssigned(dir, "new-v2", "body", nil, nil, "audit", "", "", "coord", "v1legacy", false)
	if err != nil {
		t.Fatalf("v1->v2 migration TaskAddAssigned failed: %v", err)
	}
	shown2, _, _, err := TaskShow(dir, t2)
	if err != nil || shown2.Assignee != "audit" {
		t.Fatalf("post-migration TaskShow = %+v err=%v", shown2, err)
	}
}

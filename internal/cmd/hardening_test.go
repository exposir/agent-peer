package cmd

import (
	"compress/gzip"
	"context"
	"database/sql"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/exposir/agent-peer/internal/board"
	"github.com/exposir/agent-peer/internal/store"
)

func TestMvRunShellCommandTimeoutReapsGroup(t *testing.T) {
	work := t.TempDir()
	out, rc := mvRunShellCommand(work, "echo hi; echo err >&2; exit 7", false)
	if rc != 7 || !strings.Contains(out, "hi") || !strings.Contains(out, "err") {
		t.Fatalf("basic shell rc=%d out=%q", rc, out)
	}

	t.Setenv("PEER_VERIFY_TIMEOUT", "1")
	pidFile := filepath.Join(work, "bg.pid")
	start := time.Now()
	out, rc = mvRunShellCommand(work, fmt.Sprintf("sleep 30 & echo $! > %q; echo started; sleep 30", pidFile), false)
	if rc != 124 {
		t.Fatalf("timeout rc=%d want 124 out=%q", rc, out)
	}
	if !strings.Contains(out, "started") || !strings.Contains(out, "超时") {
		t.Fatalf("timeout output missing markers: %q", out)
	}
	if elapsed := time.Since(start); elapsed > 5*time.Second {
		t.Fatalf("verify timeout hung for %s", elapsed)
	}
	b, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatalf("missing background pid: %v", err)
	}
	cpid, _ := strconv.Atoi(strings.TrimSpace(string(b)))
	deadline := time.Now().Add(2 * time.Second)
	for opsPIDLiveStr(strconv.Itoa(cpid)) && time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
	}
	if opsPIDLiveStr(strconv.Itoa(cpid)) {
		_ = syscall.Kill(cpid, syscall.SIGKILL)
		t.Fatalf("background child %d survived verify timeout", cpid)
	}
}

func TestForkNamedNumberingSkipsSiblingPrefix(t *testing.T) {
	home := btSetupHome(t)
	btFakeClaude(t)
	repo := btSetupRepo(t)
	btMkTopic(t, home, "main1", "claude", "s-main", repo)
	btSetCurrent(t, home, "S", "claude", "main1")

	fork := func(name string) string {
		t.Helper()
		a, _, errb := btNewApp(t, "任务 "+name+"\n")
		if rc := a.cmdFork([]string{"--scope", "S", "--name", name}); rc != 0 {
			t.Fatalf("fork %s rc=%d stderr=%s", name, rc, errb.String())
		}
		a.LM.ReleaseAll()
		lines := store.ReadLines(filepath.Join(home, "topics", "main1", "branches"))
		if len(lines) == 0 {
			t.Fatalf("branches file empty after fork %s", name)
		}
		return lines[len(lines)-1]
	}
	if got := fork("a"); got != "main1.b1-a" {
		t.Fatalf("first named fork=%q want main1.b1-a", got)
	}
	if got := fork("b"); got != "main1.b2-b" {
		t.Fatalf("second named fork=%q want main1.b2-b", got)
	}
	if err := os.MkdirAll(filepath.Join(home, "topics", "main1.b3-other"), 0o755); err != nil {
		t.Fatal(err)
	}
	if got := fork("c"); got != "main1.b4-c" {
		t.Fatalf("named fork after sibling prefix=%q want main1.b4-c", got)
	}
	if err := os.MkdirAll(filepath.Join(home, "topics", "main1.b5"), 0o755); err != nil {
		t.Fatal(err)
	}
	if got := fork("d"); got != "main1.b6-d" {
		t.Fatalf("named fork after bare .b5=%q want main1.b6-d", got)
	}
	a, _, errb := btNewApp(t, "无名分支\n")
	if rc := a.cmdFork([]string{"--scope", "S"}); rc != 0 {
		t.Fatalf("unnamed fork rc=%d stderr=%s", rc, errb.String())
	}
	lines := store.ReadLines(filepath.Join(home, "topics", "main1", "branches"))
	if got := lines[len(lines)-1]; got != "main1.b7" {
		t.Fatalf("unnamed fork after occupied numbers=%q want main1.b7", got)
	}
}

func TestForkReadonlySkipsSameRepoWarning(t *testing.T) {
	home := btSetupHome(t)
	btFakeClaude(t)
	repo := btSetupRepo(t)
	mainDir := btMkTopic(t, home, "main1", "claude", "s-main", repo)
	btSetCurrent(t, home, "S", "claude", "main1")
	btWrite(t, filepath.Join(mainDir, "lock", "pid"), strconv.Itoa(os.Getpid())+"\n")
	t.Cleanup(func() { _ = os.RemoveAll(filepath.Join(mainDir, "lock")) })

	a1, _, e1 := btNewApp(t, "写分支\n")
	if rc := a1.cmdFork([]string{"--scope", "S", "--name", "w"}); rc != 0 {
		t.Fatalf("write fork rc=%d stderr=%s", rc, e1.String())
	}
	if !strings.Contains(e1.String(), "注意：话题 main1 正在同一个 git 工作树") {
		t.Fatalf("expected same-repo warning for write fork: %s", e1.String())
	}
	a1.LM.ReleaseAll()

	a2, _, e2 := btNewApp(t, "读分支\n")
	if rc := a2.cmdFork([]string{"--scope", "S", "--name", "r", "--readonly"}); rc != 0 {
		t.Fatalf("readonly fork rc=%d stderr=%s", rc, e2.String())
	}
	if strings.Contains(e2.String(), "注意：话题 main1 正在同一个 git 工作树") {
		t.Fatalf("readonly fork must not warn about same-repo write conflict: %s", e2.String())
	}
}

func TestSpawnAndDiscussWorkersPassWait(t *testing.T) {
	makeFakeBins(t, "claude", "codex", "qodercli", "dsh", "opencode", "pi")
	var mu sync.Mutex
	var waits []bool
	hookRunAsk(t, func(a *App, opts AskOpts) int {
		mu.Lock()
		waits = append(waits, opts.Wait)
		mu.Unlock()
		fmt.Fprintf(opts.Out, "ok %s\n", opts.Topic)
		return 0
	})

	app, _, errb, _ := newTestApp(t, "@a\n任务A\n@b\n任务B\n")
	if rc := app.cmdSpawn([]string{"-n", "2", "--parallel", "2"}); rc != 0 {
		t.Fatalf("spawn rc=%d err=%s", rc, errb.String())
	}
	app2, _, errb2, _ := newTestApp(t, "两路讨论\n")
	if rc := app2.cmdDiscuss([]string{"qoder", "-n", "2", "--rounds", "1", "--parallel", "1"}); rc != 0 {
		t.Fatalf("discuss sync rc=%d err=%s", rc, errb2.String())
	}
	app3, _, errb3, _ := newTestApp(t, "两路异步讨论\n")
	if rc := app3.cmdDiscuss([]string{"qoder", "-n", "2", "--rounds", "1", "--parallel", "1", "--async"}); rc != 0 {
		t.Fatalf("discuss async rc=%d err=%s", rc, errb3.String())
	}

	mu.Lock()
	defer mu.Unlock()
	if len(waits) != 6 {
		t.Fatalf("expected 6 worker calls (2 spawn + 2 sync + 2 async), got %d", len(waits))
	}
	for i, w := range waits {
		if !w {
			t.Fatalf("worker call %d did not pass Wait=true", i)
		}
	}
}

func TestSpawnWaitsUnderSharedScopeInsteadOfRC3(t *testing.T) {
	e := newCoreTestEnv(t)
	// Fake claude returns a static single-line JSON result (prompt newlines would
	// break the default test script's JSON string interpolation).
	fakeBin := t.TempDir()
	script := "#!/bin/sh\nprintf '{\"type\":\"result\",\"subtype\":\"success\",\"session_id\":\"sid-spawn\",\"result\":\"spawn ok\"}\\n'\n"
	if err := os.WriteFile(filepath.Join(fakeBin, "claude"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", fakeBin+string(os.PathListSeparator)+os.Getenv("PATH"))

	btMkTopic(t, e.home, "root", "claude", "s-root", e.work)
	btSetCurrent(t, e.home, "S", "claude", "root")

	// A live external topic occupies the only concurrency slot in scope S.
	blockerDir := btMkTopic(t, e.home, "blocker", "claude", "s-block", e.work)
	blockerLock := filepath.Join(blockerDir, "lock")
	btWrite(t, filepath.Join(blockerLock, "pid"), strconv.Itoa(os.Getpid())+"\n")
	_ = store.AppendUniqueLine(filepath.Join(e.home, "current", "S", ".topics"), "root")
	_ = store.AppendUniqueLine(filepath.Join(e.home, "current", "S", ".topics"), "blocker")
	go func() {
		time.Sleep(300 * time.Millisecond)
		_ = os.RemoveAll(blockerLock)
	}()

	rc, out, errS := e.run([]string{"spawn", "claude", "--scope", "S", "--from", "root", "-n", "1", "--parallel", "1", "--timeout", "30"}, "@only\n排查任务\n")
	if rc != 0 {
		t.Fatalf("spawn under shared scope rc=%d out=%q err=%q", rc, out, errS)
	}
	if !strings.Contains(out, "成功=1/1") {
		t.Fatalf("spawn report missing success: %s", out)
	}
}

func TestGCCompressDays(t *testing.T) {
	e := newCoreTestEnv(t)
	d := btMkTopic(t, e.home, "old-topic", "claude", "s-old", e.work)
	if err := store.StateWrite(d, "waiting", 0, "", ""); err != nil {
		t.Fatal(err)
	}
	oldLog := filepath.Join(d, "raw", "001-claude.log")
	recentLog := filepath.Join(d, "raw", "002-claude.log")
	btWrite(t, oldLog, "old raw log content\n")
	btWrite(t, recentLog, "recent raw log content\n")
	oldTime := time.Now().Add(-72 * time.Hour)
	if err := os.Chtimes(oldLog, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	if _, err := board.AppendPost(d, "a", "", "post", "hello board", nil, nil); err != nil {
		t.Fatal(err)
	}

	// Active (live lock) and running-state topics must be skipped.
	act := btMkTopic(t, e.home, "active-topic", "claude", "s-act", e.work)
	_ = store.StateWrite(act, "waiting", 0, "", "")
	actLog := filepath.Join(act, "raw", "001-claude.log")
	btWrite(t, actLog, "active old log\n")
	_ = os.Chtimes(actLog, oldTime, oldTime)
	btWrite(t, filepath.Join(act, "lock", "pid"), strconv.Itoa(os.Getpid())+"\n")

	runD := btMkTopic(t, e.home, "running-topic", "claude", "s-run", e.work)
	_ = store.StateWrite(runD, "running", 0, "", "")
	runLog := filepath.Join(runD, "raw", "001-claude.log")
	btWrite(t, runLog, "running old log\n")
	_ = os.Chtimes(runLog, oldTime, oldTime)

	// Hold a second connection with uncheckpointed WAL rows.
	db, err := sql.Open("sqlite", filepath.Join(d, "board.db"))
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	conn, err := db.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = conn.Close()
		_ = db.Close()
	}()
	if _, err := conn.ExecContext(context.Background(), "INSERT INTO posts(time, author, topic, kind, body) VALUES('t','a','old-topic','post','wal row')"); err != nil {
		t.Fatal(err)
	}
	walPath := filepath.Join(d, "board.db-wal")
	if wfi, err := os.Stat(walPath); err != nil || wfi.Size() == 0 {
		t.Fatalf("expected non-empty WAL before gc: %v err=%v", wfi, err)
	}

	// Argument validation.
	if rc, _, errS := e.run([]string{"gc", "--compress-days", "-1"}, ""); rc != 1 || !strings.Contains(errS, "非负整数") {
		t.Fatalf("negative compress-days: rc=%d err=%q", rc, errS)
	}
	if rc, _, errS := e.run([]string{"gc", "--compress-days"}, ""); rc != 1 || !strings.Contains(errS, "需要参数") {
		t.Fatalf("missing compress-days value: rc=%d err=%q", rc, errS)
	}

	// Dry run reports only and touches nothing.
	rc, out, errS := e.run([]string{"gc", "--compress-days", "1"}, "")
	if rc != 0 {
		t.Fatalf("gc dry-run rc=%d err=%q", rc, errS)
	}
	for _, want := range []string{
		"日志压缩（可压缩）：" + oldLog,
		"WAL 回收（可回收）：" + filepath.Join(d, "board.db"),
		"存储压缩：",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("dry-run missing %q:\n%s", want, out)
		}
	}
	if strings.Contains(out, actLog) || strings.Contains(out, runLog) || strings.Contains(out, recentLog) {
		t.Fatalf("dry-run selected ineligible logs:\n%s", out)
	}
	if _, err := os.Stat(oldLog); err != nil {
		t.Fatalf("dry-run removed original log: %v", err)
	}
	if _, err := os.Stat(oldLog + ".gz"); !os.IsNotExist(err) {
		t.Fatalf("dry-run created gz: %v", err)
	}

	// Narrow --topic dry run also reports the topic's candidate.
	rc, out, errS = e.run([]string{"gc", "--topic", "old-topic", "--compress-days", "1"}, "")
	if rc != 0 || !strings.Contains(out, "日志压缩（可压缩）："+oldLog) {
		t.Fatalf("narrow compress dry-run rc=%d out=%q err=%q", rc, out, errS)
	}

	// Apply: atomic gzip + WAL truncation.
	rc, out, errS = e.run([]string{"gc", "--yes", "--compress-days", "1"}, "")
	if rc != 0 {
		t.Fatalf("gc --yes --compress-days rc=%d err=%q", rc, errS)
	}
	if !strings.Contains(out, "日志压缩（已压缩）：") || !strings.Contains(out, "WAL 回收（已回收）：") {
		t.Fatalf("apply output missing compression markers:\n%s", out)
	}
	if _, err := os.Stat(oldLog); !os.IsNotExist(err) {
		t.Fatalf("original log should be removed after compression: %v", err)
	}
	gzPath := oldLog + ".gz"
	f, err := os.Open(gzPath)
	if err != nil {
		t.Fatalf("gzip output missing: %v", err)
	}
	zr, err := gzip.NewReader(f)
	if err != nil {
		_ = f.Close()
		t.Fatalf("gzip reader: %v", err)
	}
	data, err := io.ReadAll(zr)
	_ = zr.Close()
	_ = f.Close()
	if err != nil || string(data) != "old raw log content\n" {
		t.Fatalf("gzip content mismatch: %q err=%v", string(data), err)
	}
	if _, err := os.Stat(recentLog); err != nil {
		t.Fatalf("recent log should remain: %v", err)
	}
	if _, err := os.Stat(actLog); err != nil {
		t.Fatalf("active topic log should remain: %v", err)
	}
	if _, err := os.Stat(runLog); err != nil {
		t.Fatalf("running topic log should remain: %v", err)
	}
	if wfi, err := os.Stat(walPath); err == nil && wfi.Size() != 0 {
		t.Fatalf("WAL not truncated: %d bytes", wfi.Size())
	}
	if got := store.Turns(d); got != 2 {
		t.Fatalf("store.Turns after compression=%d want 2", got)
	}
	if got := opsTurnsCount(d); got != 2 {
		t.Fatalf("opsTurnsCount after compression=%d want 2", got)
	}
	if got := opsLatestRawLog(d); got != recentLog {
		t.Fatalf("opsLatestRawLog=%q want %q", got, recentLog)
	}

	// A topic whose only raw log is gz is ignored by the plain-log tail finder.
	gzOnly := btMkTopic(t, e.home, "gz-only", "claude", "s-gz", e.work)
	gzLog := filepath.Join(gzOnly, "raw", "001-claude.log")
	btWrite(t, gzLog, "compressed log\n")
	if err := os.Rename(gzLog, gzLog+".gz"); err != nil {
		t.Fatal(err)
	}
	if got := opsLatestRawLog(gzOnly); got != "" {
		t.Fatalf("opsLatestRawLog on gz-only topic=%q want empty", got)
	}
	if got := opsTurnsCount(gzOnly); got != 1 {
		t.Fatalf("opsTurnsCount on gz-only topic=%d want 1", got)
	}
}

func TestRunningBoundedTailAndGzLog(t *testing.T) {
	e := newCoreTestEnv(t)
	live := btMkTopic(t, e.home, "live-tail", "claude", "s-live", e.work)
	btWrite(t, filepath.Join(live, "lock", "pid"), strconv.Itoa(os.Getpid())+"\n")
	btWrite(t, filepath.Join(live, "lock", "info"), "agent=claude\ncwd="+e.work+"\n")
	raw := filepath.Join(live, "raw", "001-claude.log")
	var sb strings.Builder
	sb.WriteString("HEAD_MARKER_NOT_IN_TAIL\n")
	sb.WriteString(strings.Repeat("noise line\n", 20000))
	sb.WriteString("TAIL_MARKER_END\n")
	btWrite(t, raw, sb.String())

	gzOnly := btMkTopic(t, e.home, "gz-tail", "claude", "s-gz", e.work)
	btWrite(t, filepath.Join(gzOnly, "lock", "pid"), strconv.Itoa(os.Getpid())+"\n")
	btWrite(t, filepath.Join(gzOnly, "lock", "info"), "agent=claude\ncwd="+e.work+"\n")
	btWrite(t, filepath.Join(gzOnly, "raw", "001-claude.log.gz"), "not-a-real-gzip")
	btWrite(t, filepath.Join(e.home, "current", "S", ".topics"), "live-tail\ngz-tail\n")

	rc, out, errS := e.run([]string{"running", "--scope", "S"}, "")
	if rc != 0 {
		t.Fatalf("running rc=%d err=%s", rc, errS)
	}
	if !strings.Contains(out, "# live-tail") || !strings.Contains(out, "TAIL_MARKER_END") {
		t.Fatalf("running output missing bounded tail:\n%s", out)
	}
	if strings.Contains(out, "HEAD_MARKER_NOT_IN_TAIL") {
		t.Fatalf("running read beyond bounded tail window:\n%s", out)
	}
	if !strings.Contains(out, "# gz-tail") || strings.Contains(out, "not-a-real-gzip") {
		t.Fatalf("running should ignore .gz raw log gracefully:\n%s", out)
	}
}

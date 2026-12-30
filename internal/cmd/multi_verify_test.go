package cmd

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/exposir/agent-peer/internal/board"
	"github.com/exposir/agent-peer/internal/store"
)

func newTestApp(t *testing.T, stdin string) (*App, *bytes.Buffer, *bytes.Buffer, string) {
	t.Helper()
	home := t.TempDir()
	for _, k := range []string{
		"PEER_READONLY", "PEER_OFFLINE", "PEER_ROOT_TOPIC", "PEER_TOPIC",
		"PEER_SPAWN_MIX", "PEER_SPAWN_MODEL", "PEER_SPAWN_PARALLEL", "PEER_SPAWN_TIMEOUT",
		"PEER_SPAWN_CLAUDE_MODEL", "PEER_SPAWN_CODEX_MODEL", "PEER_SPAWN_DST_MODEL",
		"PEER_SPAWN_STAGGER", "PEER_DISCUSS_STAGGER", "PEER_DISCUSS_TIMEOUT",
	} {
		t.Setenv(k, "")
	}
	t.Setenv("PEER_HOME", home)
	t.Setenv("PEER_SCOPE", "testscope")
	t.Setenv("PEER_FROM", "tester")
	t.Setenv("PEER_MAX_PARALLEL", "32")
	t.Setenv("PEER_TIMEOUT", "1800")

	cfg := store.LoadConfig()
	var out, errb bytes.Buffer
	app := &App{
		Cfg:    cfg,
		Stdin:  strings.NewReader(stdin),
		Stdout: &out,
		Stderr: &errb,
		LM:     store.NewLockManager(),
	}
	return app, &out, &errb, home
}

func makeFakeBins(t *testing.T, names ...string) string {
	t.Helper()
	dir := t.TempDir()
	for _, name := range names {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	return dir
}

func writeExecutable(t *testing.T, dir, name, body string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

func hookRunAsk(t *testing.T, fn func(*App, AskOpts) int) {
	t.Helper()
	prev := multiRunAsk
	multiRunAsk = fn
	t.Cleanup(func() { multiRunAsk = prev })
}

func makeTopic(t *testing.T, cfg *store.Config, topic, agent, session, cwd string) string {
	t.Helper()
	tdir := cfg.TopicDir(topic)
	if err := os.MkdirAll(filepath.Join(tdir, "raw"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := store.MetaWrite(tdir, agent, session, cwd); err != nil {
		t.Fatal(err)
	}
	return tdir
}

func runGitT(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmdArgs := append([]string{"-C", dir}, args...)
	out, err := exec.Command("git", cmdArgs...).CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, out)
	}
	return string(out)
}

func initTempRepo(t *testing.T) string {
	t.Helper()
	repo := t.TempDir()
	runGitT(t, repo, "init", "-q")
	runGitT(t, repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "init")
	return repo
}

func spawnRootFromOutput(t *testing.T, out string) string {
	t.Helper()
	m := regexp.MustCompile(`(?m)^# Spawn 汇总：主话题=([^ ]+)`).FindStringSubmatch(out)
	if m == nil {
		t.Fatalf("report header missing in output:\n%s", out)
	}
	return m[1]
}

func discussRootFromErr(t *testing.T, errOut string) string {
	t.Helper()
	m := regexp.MustCompile(`主话题=([^ ]+)`).FindStringSubmatch(errOut)
	if m == nil {
		t.Fatalf("root topic missing in stderr:\n%s", errOut)
	}
	return m[1]
}

func findReport(t *testing.T, dir, prefix string) string {
	t.Helper()
	matches, err := filepath.Glob(filepath.Join(dir, prefix+"-*.md"))
	if err != nil {
		t.Fatal(err)
	}
	if len(matches) == 0 {
		t.Fatalf("no report %s-*.md in %s", prefix, dir)
	}
	if len(matches) > 1 {
		t.Fatalf("expected one report, got %v", matches)
	}
	b, err := os.ReadFile(matches[0])
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestSpawnDefaultMixParallelReadonlyAndReport(t *testing.T) {
	makeFakeBins(t, "claude", "codex", "qodercli", "dsh", "opencode", "pi")
	in := "@preamble\n只读排查，附文件路径与行号\n" +
		"@angle-01\n排查方向 1\n" +
		"@angle-02\n排查方向 2\n" +
		"@angle-03\n排查方向 3\n"
	app, out, errb, home := newTestApp(t, in)

	var mu sync.Mutex
	var calls []AskOpts
	var current, peak int32
	hookRunAsk(t, func(a *App, opts AskOpts) int {
		n := atomic.AddInt32(&current, 1)
		for {
			p := atomic.LoadInt32(&peak)
			if n <= p || atomic.CompareAndSwapInt32(&peak, p, n) {
				break
			}
		}
		time.Sleep(20 * time.Millisecond)
		mu.Lock()
		calls = append(calls, opts)
		mu.Unlock()
		fmt.Fprintf(opts.Out, "answer for %s\n", opts.Topic)
		atomic.AddInt32(&current, -1)
		return 0
	})

	rc := app.cmdSpawn([]string{"-n", "3", "--parallel", "2"})
	if rc != 0 {
		t.Fatalf("spawn rc=%d stderr=%s", rc, errb.String())
	}
	if atomic.LoadInt32(&peak) > 2 {
		t.Fatalf("spawn exceeded --parallel 2, peak=%d", peak)
	}
	if len(calls) != 3 {
		t.Fatalf("expected 3 worker calls, got %d", len(calls))
	}
	for _, c := range calls {
		if c.Agent != "claude" {
			t.Fatalf("default mix should use claude, got %q", c.Agent)
		}
		if !c.Readonly {
			t.Fatalf("spawn must force Readonly")
		}
		if c.Model != "group/deepseek1214[1m]#max" {
			t.Fatalf("unexpected claude spawn model %q", c.Model)
		}
		if !strings.Contains(c.Msg, "只读排查，附文件路径与行号") || !strings.Contains(c.Msg, "## 输出要求") {
			t.Fatalf("prompt missing preamble/output requirements:\n%s", c.Msg)
		}
	}
	if !strings.Contains(errb.String(), "并发上限=2") {
		t.Fatalf("startup log should include 并发上限=2: %s", errb.String())
	}

	stdout := out.String()
	root := spawnRootFromOutput(t, stdout)
	if !strings.HasPrefix(root, "spawn-") {
		t.Fatalf("expected spawn- anchor, got %q", root)
	}
	if !strings.Contains(stdout, "成功=3/3") || !strings.Contains(stdout, "claude×3") {
		t.Fatalf("unexpected spawn report:\n%s", stdout)
	}
	pdir := app.Cfg.TopicDir(root)
	meta := store.ParseKV(filepath.Join(pdir, "meta"))
	if meta["session"] != "anchor" || meta["agent"] != "claude" {
		t.Fatalf("unexpected anchor meta: %v", meta)
	}
	for _, f := range []string{"claude", ".last"} {
		if _, err := os.Stat(filepath.Join(home, "current", "testscope", f)); err == nil {
			t.Fatalf("spawn anchor must not pollute current/%s", f)
		}
	}
	topicsTxt, _ := os.ReadFile(filepath.Join(home, "current", "testscope", ".topics"))
	if !strings.Contains(string(topicsTxt), root) {
		t.Fatalf(".topics missing anchor: %q", topicsTxt)
	}
	branchesTxt, _ := os.ReadFile(filepath.Join(pdir, "branches"))
	branches := strings.Split(strings.TrimSpace(string(branchesTxt)), "\n")
	if len(branches) != 3 {
		t.Fatalf("expected 3 branches, got %v", branches)
	}
	for i, b := range branches {
		bdir := app.Cfg.TopicDir(b)
		if store.ReadTrim(filepath.Join(bdir, "parent")) != root {
			t.Fatalf("branch %s parent mismatch", b)
		}
		taskTxt := store.ReadTrim(filepath.Join(bdir, "task"))
		if taskTxt != fmt.Sprintf("排查方向 %d", i+1) {
			t.Fatalf("branch task mismatch: %q", taskTxt)
		}
	}
	tr, _ := os.ReadFile(filepath.Join(pdir, "transcript.md"))
	if !strings.Contains(string(tr), "新建聚合锚点 "+root) {
		t.Fatalf("transcript missing anchor entry: %s", tr)
	}
	report := findReport(t, pdir, "spawn")
	if !strings.Contains(report, "分支列表："+strings.Join(branches, " ")) {
		t.Fatalf("report branch list mismatch:\n%s", report)
	}
	if !strings.Contains(report, "answer for "+branches[0]) {
		t.Fatalf("report missing worker answer:\n%s", report)
	}
}

func TestSpawnMixInterleavePinnedAndCodeBlocks(t *testing.T) {
	makeFakeBins(t, "claude", "codex", "qodercli", "dsh", "opencode", "pi")
	in := "@@Preamble\n公共说明\n" +
		"@k1\n含装饰器的代码片段：\n@Override\npublic void run() {}\n@deepseek-ai/dsh-tool-web\n" +
		"@k2\n第二块走 dst 槽位\n" +
		"@@PinnedBlock [claude-code]\n钉死走 claude 的块\n"
	app, out, errb, _ := newTestApp(t, in)

	var mu sync.Mutex
	agents := map[string]string{}
	models := map[string]string{}
	hookRunAsk(t, func(a *App, opts AskOpts) int {
		mu.Lock()
		agents[opts.Topic] = opts.Agent
		models[opts.Topic] = opts.Model
		mu.Unlock()
		fmt.Fprintf(opts.Out, "ok\n")
		return 0
	})

	rc := app.cmdSpawn([]string{"--mix", "dst:1,claude:1,codex:1", "-n", "3", "--anchor"})
	if rc != 0 {
		t.Fatalf("spawn rc=%d stderr=%s", rc, errb.String())
	}
	root := spawnRootFromOutput(t, out.String())
	if !strings.Contains(out.String(), "成功=3/3") {
		t.Fatalf("unexpected report: %s", out.String())
	}
	if !strings.Contains(out.String(), "claude×2") || !strings.Contains(out.String(), "dst×1") {
		t.Fatalf("mix summary missing counts: %s", out.String())
	}
	b1 := root + ".b1-k1"
	b2 := root + ".b2-k2"
	b3 := root + ".b3-PinnedBlock"
	if agents[b1] != "dst" || models[b1] != "magpie:group/deepseek1214#max" {
		t.Fatalf("slot 1 should be dst/deepseek adapted, got %s %s", agents[b1], models[b1])
	}
	if agents[b2] != "claude" {
		t.Fatalf("slot 2 should be claude, got %s %s", agents[b2], models[b2])
	}
	if agents[b3] != "claude" || models[b3] != "group/deepseek1214[1m]#max" {
		t.Fatalf("pinned block should normalize claude-code to claude, got %s %s", agents[b3], models[b3])
	}
	task1 := store.ReadTrim(filepath.Join(app.Cfg.TopicDir(b1), "task"))
	if !strings.Contains(task1, "@Override") || !strings.Contains(task1, "@deepseek-ai/dsh-tool-web") {
		t.Fatalf("@ lines inside task body were split: %q", task1)
	}
	anchorMeta := store.ParseKV(filepath.Join(app.Cfg.TopicDir(root), "meta"))
	if anchorMeta["session"] != "anchor" {
		t.Fatalf("missing anchor meta: %v", anchorMeta)
	}
}

func TestSpawnValidationAndFailureExitCodes(t *testing.T) {
	makeFakeBins(t, "claude", "codex", "qodercli", "dsh", "opencode", "pi")
	cases := []struct {
		name  string
		args  []string
		stdin string
		want  string
	}{
		{"no-header", []string{"--scope", "S"}, "没有标签的纯文本\n", "spawn 输入需以 @标签"},
		{"agent-after-flags", []string{"--scope", "S", "claude"}, "没有标签的纯文本\n", "spawn 输入需以 @标签"},
		{"agent-and-mix", []string{"dst", "--mix", "dst:2,codex:2", "--scope", "S"}, "@a1\n任务1\n", "spawn 不能同时指定单个 agent"},
		{"preamble-agent", []string{"--scope", "S"}, "@preamble [claude]\n非法头\n@a1\n内容\n", "@preamble 不能指定 agent"},
		{"empty-block", []string{"--scope", "S"}, "@empty_task\n\n", "spawn 子任务 @empty_task 内容为空"},
		{"count-mismatch", []string{"-n", "3", "--scope", "S"}, "@a1\n任务1\n@a2\n任务2\n", "spawn 指定了 -n 3，但输入包含 2 个子任务块"},
		{"from-anchor", []string{"--from", "x", "--anchor", "--scope", "S"}, "@a1\nx\n", "spawn 不能同时指定 --from 和 --anchor"},
		{"bad-mix", []string{"--mix", "claude", "--scope", "S"}, "@a1\nx\n", "--mix 格式应为 agent:数量"},
		{"unknown", []string{"--bogus"}, "", "未知参数：--bogus"},
		{"missing-val", []string{"--mix"}, "", "--mix 需要参数"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			app, _, errb, _ := newTestApp(t, tc.stdin)
			rc := app.cmdSpawn(tc.args)
			if rc != 1 {
				t.Fatalf("rc=%d, want 1; stderr=%s", rc, errb.String())
			}
			if !strings.Contains(errb.String(), tc.want) {
				t.Fatalf("stderr %q missing %q", errb.String(), tc.want)
			}
		})
	}

	t.Run("missing-cli", func(t *testing.T) {
		app, _, errb, _ := newTestApp(t, "@a1\n任务\n")
		t.Setenv("PATH", t.TempDir())
		rc := app.cmdSpawn([]string{"dst", "--scope", "S"})
		if rc != 1 || !strings.Contains(errb.String(), "dst 的命令行 dsh 没装") {
			t.Fatalf("rc=%d stderr=%s", rc, errb.String())
		}
	})

	t.Run("partial-and-all-fail", func(t *testing.T) {
		app, out, errb, _ := newTestApp(t, "@ok\n好\n@bad\n坏\n")
		hookRunAsk(t, func(a *App, opts AskOpts) int {
			if strings.Contains(opts.Topic, ".b2-bad") {
				fmt.Fprintln(opts.Err, "line1\nline2\nline3\nline4\nline5\nboom-last")
				return 2
			}
			fmt.Fprintf(opts.Out, "good answer\n")
			return 0
		})
		rc := app.cmdSpawn([]string{"claude", "--scope", "S"})
		if rc != 0 {
			t.Fatalf("partial success should exit 0, got %d (%s)", rc, errb.String())
		}
		s := out.String()
		if !strings.Contains(s, "成功=1/2") || !strings.Contains(s, "失败 rc=2") || !strings.Contains(s, "  boom-last") {
			t.Fatalf("unexpected partial failure report:\n%s", s)
		}
		if strings.Contains(s, "  line1") {
			t.Fatalf("report should only keep last 5 err lines:\n%s", s)
		}

		app2, out2, errb2, _ := newTestApp(t, "@f1\n失败1\n")
		hookRunAsk(t, func(a *App, opts AskOpts) int {
			fmt.Fprintln(opts.Err, "quota")
			return 4
		})
		rc2 := app2.cmdSpawn([]string{"claude", "--scope", "S2"})
		if rc2 != 4 {
			t.Fatalf("all-fail should propagate 4, got %d (%s)", rc2, errb2.String())
		}
		if !strings.Contains(out2.String(), "成功=0/1") || !strings.Contains(out2.String(), "失败 rc=4") {
			t.Fatalf("unexpected all-fail report:\n%s", out2.String())
		}
	})

	t.Run("active-main-topic", func(t *testing.T) {
		app, out, errb, home := newTestApp(t, "@walk\n探路\n")
		work := t.TempDir()
		makeTopic(t, app.Cfg, "main-active", "claude", "sid-main", work)
		curDir := filepath.Join(home, "current", "testscope")
		os.MkdirAll(curDir, 0o755)
		os.WriteFile(filepath.Join(curDir, "claude"), []byte("main-active\n"), 0o644)
		os.WriteFile(filepath.Join(curDir, ".last"), []byte("claude\n"), 0o644)
		hookRunAsk(t, func(a *App, opts AskOpts) int {
			if opts.CWD != work {
				t.Errorf("cwd=%q want %q", opts.CWD, work)
			}
			fmt.Fprintf(opts.Out, "ok\n")
			return 0
		})
		rc := app.cmdSpawn([]string{"claude", "--scope", "testscope"})
		if rc != 0 {
			t.Fatalf("rc=%d stderr=%s", rc, errb.String())
		}
		if !strings.Contains(out.String(), "主话题=main-active") {
			t.Fatalf("spawn should attach to active main topic:\n%s", out.String())
		}
		got, _ := os.ReadFile(filepath.Join(curDir, "claude"))
		if strings.TrimSpace(string(got)) != "main-active" {
			t.Fatalf("current pointer changed: %q", got)
		}
	})
}

func TestDiscussSyncMultiRoundConvergeAndVerify(t *testing.T) {
	makeFakeBins(t, "claude", "codex", "qodercli", "dsh", "opencode", "pi")
	app, out, errb, _ := newTestApp(t, "多路讨论题\n")

	var mu sync.Mutex
	var msgs []string
	hookRunAsk(t, func(a *App, opts AskOpts) int {
		firstLine := opts.Msg
		if idx := strings.IndexByte(firstLine, '\n'); idx >= 0 {
			firstLine = firstLine[:idx]
		}
		round := 0
		switch {
		case strings.Contains(firstLine, "· 第 1/"):
			round = 1
		case strings.Contains(firstLine, "· 第 2/"):
			round = 2
		case strings.Contains(firstLine, "· 第 3/"):
			round = 3
		}
		mu.Lock()
		msgs = append(msgs, opts.Msg)
		mu.Unlock()
		root := store.ReadTrim(filepath.Join(a.Cfg.TopicDir(opts.Topic), "parent"))
		pdir := a.Cfg.TopicDir(root)
		if round > 0 {
			_, _ = board.AppendPost(pdir, opts.Topic, opts.Topic, "idea", fmt.Sprintf("R%d-post by %s", round, opts.Topic), nil, nil)
			if round == 2 && strings.Contains(opts.Topic, ".b1-") {
				_, _ = board.AppendPost(pdir, opts.Topic, opts.Topic, "converge", "FINAL_PROOF_OK", nil, nil)
			}
		}
		fmt.Fprintf(opts.Out, "ok R%d\n", round)
		return 0
	})

	rc := app.cmdDiscuss([]string{"qoder", "-n", "2", "--rounds", "3", "--parallel", "2", "--verify", "echo VERIFY_GREEN"})
	if rc != 0 {
		t.Fatalf("discuss rc=%d stderr=%s", rc, errb.String())
	}
	root := discussRootFromErr(t, errb.String())
	if len(msgs) != 4 {
		t.Fatalf("expected 4 calls (2 branches x 2 rounds before converge), got %d", len(msgs))
	}
	round1, round2 := 0, 0
	orig := false
	for _, m := range msgs {
		if strings.Contains(m, "· 第 1/3 轮") {
			round1++
		}
		if strings.Contains(m, "· 第 2/3 轮同步") {
			round2++
			if !strings.Contains(m, "R1-post by") {
				t.Fatalf("round 2 prompt missing incremental board delta:\n%s", m)
			}
			if !strings.Contains(m, "当前任务池") {
				t.Fatalf("round 2 prompt missing task snapshot:\n%s", m)
			}
			if !strings.Contains(m, "硬验收门禁：`echo VERIFY_GREEN`") {
				t.Fatalf("round 2 prompt missing verify hint:\n%s", m)
			}
		}
		if strings.Contains(m, "[多路黑板协作 1/2 · 第 1/3 轮]") && strings.Contains(m, "主话题："+root) {
			orig = true
		}
	}
	if round1 != 2 || round2 != 2 || !orig {
		t.Fatalf("unexpected round prompt distribution: round1=%d round2=%d orig=%v", round1, round2, orig)
	}
	if !strings.Contains(errb.String(), "第 2/3 轮完成：成功=2/2（失败=0）") {
		t.Fatalf("missing round 2 completion log:\n%s", errb.String())
	}
	if !strings.Contains(errb.String(), "在第 2 轮达成收敛并通过验证命令") {
		t.Fatalf("missing converge log:\n%s", errb.String())
	}
	stdout := out.String()
	if !strings.Contains(stdout, "# Discuss 汇总：主话题="+root+"（2 路 × 最多 3 轮）") {
		t.Fatalf("report header mismatch:\n%s", stdout)
	}
	if !strings.Contains(stdout, "提前收敛：第 2 轮") || !strings.Contains(stdout, "波次遥测") {
		t.Fatalf("report missing convergence/waves:\n%s", stdout)
	}
	if strings.Contains(stdout, "## 最终验证命令") {
		t.Fatalf("early-converged run should not emit final verify section:\n%s", stdout)
	}
	pdir := app.Cfg.TopicDir(root)
	branchesTxt, _ := os.ReadFile(filepath.Join(pdir, "branches"))
	branches := strings.Split(strings.TrimSpace(string(branchesTxt)), "\n")
	if len(branches) != 2 || branches[0] != root+".b1-p01" || branches[1] != root+".b2-p02" {
		t.Fatalf("unexpected branches: %v", branches)
	}
	// contract + 2 forks + 4 ideas + converge + PASS verify
	counts, allPosts, err := board.TaskList(pdir, "", nil, "")
	_ = counts
	_ = err
	_ = allPosts
	read, err := board.Read(pdir, board.ReadOpts{})
	if err != nil {
		t.Fatal(err)
	}
	kinds := map[string]int{}
	for _, p := range read.Entries {
		kinds[p.Kind]++
	}
	if kinds["contract"] != 1 || kinds["fork"] != 2 || kinds["idea"] != 4 || kinds["converge"] != 1 || kinds["verify"] != 1 {
		t.Fatalf("unexpected board post kinds: %v", kinds)
	}
	passFound := false
	for _, p := range read.Entries {
		if p.Kind == "verify" && strings.Contains(p.Body, "PASS（第 2 轮后收敛验证通过）：VERIFY_GREEN") {
			passFound = true
		}
	}
	if !passFound {
		t.Fatalf("missing converge PASS verify post")
	}
	reportText := findReport(t, pdir, "discuss")
	if !strings.Contains(reportText, "## 任务池总览") || !strings.Contains(reportText, "## 全量看板紧凑索引") {
		t.Fatalf("report missing sections:\n%s", reportText)
	}
	st := store.StateRead(pdir)
	if st == nil || st.Status != "waiting" {
		t.Fatalf("unexpected state: %+v", st)
	}
}

func TestDiscussSyncFinalVerifyAndReusedTopicIgnoresOldConverge(t *testing.T) {
	makeFakeBins(t, "claude", "codex", "qodercli", "dsh", "opencode", "pi")

	t.Run("final-verify", func(t *testing.T) {
		app, out, errb, _ := newTestApp(t, "两轮讨论\n")
		var calls int32
		hookRunAsk(t, func(a *App, opts AskOpts) int {
			atomic.AddInt32(&calls, 1)
			fmt.Fprintf(opts.Out, "ok\n")
			return 0
		})
		rc := app.cmdDiscuss([]string{"qoder", "-n", "2", "--rounds", "2", "--parallel", "2", "--verify", "echo VERIFY_GREEN"})
		if rc != 0 {
			t.Fatalf("rc=%d stderr=%s", rc, errb.String())
		}
		if atomic.LoadInt32(&calls) != 4 {
			t.Fatalf("expected 4 calls, got %d", calls)
		}
		if !strings.Contains(errb.String(), "第 2/2 轮完成") {
			t.Fatalf("missing round 2 log: %s", errb.String())
		}
		stdout := out.String()
		if strings.Contains(stdout, "提前收敛") {
			t.Fatalf("should not converge early:\n%s", stdout)
		}
		if !strings.Contains(stdout, "## 最终验证命令（rc=0）") || !strings.Contains(stdout, "VERIFY_GREEN") {
			t.Fatalf("missing final verify section:\n%s", stdout)
		}
		root := discussRootFromErr(t, errb.String())
		read, _ := board.Read(app.Cfg.TopicDir(root), board.ReadOpts{Kind: "verify"})
		if len(read.Entries) != 1 || !strings.Contains(read.Entries[0].Body, "FINAL PASS：VERIFY_GREEN") {
			t.Fatalf("missing FINAL PASS post: %+v", read.Entries)
		}
	})

	t.Run("old-converge-ignored", func(t *testing.T) {
		app, out, errb, _ := newTestApp(t, "复用旧话题\n")
		work := t.TempDir()
		makeTopic(t, app.Cfg, "oldmain", "qoder", "sid-old", work)
		pdir := app.Cfg.TopicDir("oldmain")
		if _, err := board.AppendPost(pdir, "tester", "oldmain", "converge", "OLD_CONVERGE", nil, nil); err != nil {
			t.Fatal(err)
		}
		var calls int32
		hookRunAsk(t, func(a *App, opts AskOpts) int {
			atomic.AddInt32(&calls, 1)
			fmt.Fprintf(opts.Out, "ok\n")
			return 0
		})
		rc := app.cmdDiscuss([]string{"qoder", "-n", "2", "--rounds", "2", "--parallel", "2", "--from", "oldmain"})
		if rc != 0 {
			t.Fatalf("rc=%d stderr=%s", rc, errb.String())
		}
		if atomic.LoadInt32(&calls) != 4 {
			t.Fatalf("old converge should be ignored; calls=%d", calls)
		}
		if !strings.Contains(errb.String(), "第 2/2 轮完成") || strings.Contains(out.String(), "提前收敛") {
			t.Fatalf("unexpected reuse behavior:\nstdout=%s\nstderr=%s", out.String(), errb.String())
		}
	})
}

func TestDiscussParseAndValidation(t *testing.T) {
	makeFakeBins(t, "claude", "codex", "qodercli", "dsh", "opencode", "pi")

	pre, roles, _, err := mvParseDiscussInput("公共背景\n@a\n角色A\n@b [codex]\n角色B\n", 0)
	if err != nil {
		t.Fatal(err)
	}
	if pre != "公共背景" || len(roles) != 2 || roles[0].safeTag != "a" || roles[1].pinAg != "codex" {
		t.Fatalf("unexpected parse: pre=%q roles=%+v", pre, roles)
	}
	pre, roles, _, err = mvParseDiscussInput("@only\n角色一\n", 2)
	if err != nil {
		t.Fatal(err)
	}
	if len(roles) != 2 || roles[1].tag != "p02" || roles[1].body != "第 2/2 号独立成员。" || pre != "" {
		t.Fatalf("auto-fill mismatch: pre=%q roles=%+v", pre, roles)
	}
	_, _, _, err = mvParseDiscussInput("@a\nx\n@b\ny\n@c\nz\n", 2)
	if err == nil || !strings.Contains(err.Error(), "指定了 -n 2，但输入包含 3 个 @角色块") {
		t.Fatalf("expected too-many-roles error, got %v", err)
	}
	_, _, _, err = mvParseDiscussInput("@a\nx\n", 1)
	if err == nil {
		t.Fatal("expected validation error for <2 roles")
	}

	checks := []struct {
		args []string
		want string
	}{
		{[]string{"qoder", "-n", "1", "--scope", "S"}, "-n/--agents 必须是 2-100 的整数"},
		{[]string{"qoder", "--rounds", "0", "--scope", "S"}, "--rounds 必须是 1-20 的整数"},
		{[]string{"--rounds", "0", "--scope", "S", "qoder"}, "--rounds 必须是 1-20 的整数"},
		{[]string{"qoder", "--parallel", "0", "--scope", "S"}, "--parallel 必须是正整数"},
		{[]string{"qoder", "--timeout", "5", "--scope", "S"}, "--timeout 必须是 ≥10 的整数"},
		{[]string{"qoder", "--readonly", "--worktree", "--scope", "S"}, "--readonly 与 --worktree 不能同时使用"},
		{[]string{"qoder", "--base", "HEAD", "--scope", "S"}, "--base 必须配合 --worktree 使用"},
		{[]string{"qoder", "--bogus", "--scope", "S"}, "未知参数：--bogus"},
		{[]string{"qoder", "--rounds", "--scope", "S"}, "--rounds 需要参数"},
	}
	for _, tc := range checks {
		app, _, errb, _ := newTestApp(t, "x\n")
		rc := app.cmdDiscuss(tc.args)
		if rc != 1 || !strings.Contains(errb.String(), tc.want) {
			t.Fatalf("args %v: rc=%d stderr=%q want %q", tc.args, rc, errb.String(), tc.want)
		}
	}
}

func TestDiscussSyncWorktree(t *testing.T) {
	makeFakeBins(t, "claude", "codex", "qodercli", "dsh", "opencode", "pi")
	repo := initTempRepo(t)
	repoReal, _ := filepath.EvalSymlinks(repo)
	app, out, errb, home := newTestApp(t, "worktree 讨论\n")

	var mu sync.Mutex
	cwds := map[string]string{}
	hookRunAsk(t, func(a *App, opts AskOpts) int {
		mu.Lock()
		cwds[opts.Topic] = opts.CWD
		mu.Unlock()
		fmt.Fprintf(opts.Out, "ok\n")
		return 0
	})
	rc := app.cmdDiscuss([]string{"qoder", "-n", "2", "--rounds", "1", "--parallel", "2", "--worktree", "--cwd", repo})
	if rc != 0 {
		t.Fatalf("rc=%d stderr=%s", rc, errb.String())
	}
	root := discussRootFromErr(t, errb.String())
	pdir := app.Cfg.TopicDir(root)
	branchesTxt, _ := os.ReadFile(filepath.Join(pdir, "branches"))
	branches := strings.Split(strings.TrimSpace(string(branchesTxt)), "\n")
	for _, b := range branches {
		if !strings.HasPrefix(cwds[b], filepath.Join(home, "worktrees")) {
			t.Fatalf("branch %s should run in worktree, got %q", b, cwds[b])
		}
		if _, err := os.Stat(cwds[b]); err != nil {
			t.Fatalf("worktree dir missing: %v", err)
		}
		kv := store.ParseKV(filepath.Join(app.Cfg.TopicDir(b), "worktree"))
		if kv["repo"] != repoReal || !strings.HasPrefix(kv["branch"], "peer/"+b) || len(kv["base_sha"]) != 40 {
			t.Fatalf("unexpected worktree metadata for %s: %v (repoReal=%s)", b, kv, repoReal)
		}
	}
	report := findReport(t, pdir, "discuss")
	if !strings.Contains(report, "共享黑板：") || !strings.Contains(out.String(), "# Discuss 汇总：") {
		t.Fatalf("unexpected report:\n%s", report)
	}

	// --worktree outside a git repository must fail.
	plain := t.TempDir()
	app2, _, errb2, _ := newTestApp(t, "非git\n")
	rc2 := app2.cmdDiscuss([]string{"qoder", "-n", "2", "--rounds", "1", "--worktree", "--cwd", plain})
	if rc2 != 1 || !strings.Contains(errb2.String(), "无效基线引用") {
		t.Fatalf("non-git worktree rc=%d stderr=%s", rc2, errb2.String())
	}
}

func seedAsyncTopic(t *testing.T, app *App, topic string, nTasks int) (pdir string, ids []int) {
	t.Helper()
	work := t.TempDir()
	makeTopic(t, app.Cfg, topic, "qoder", "sid-async", work)
	pdir = app.Cfg.TopicDir(topic)
	for i := 1; i <= nTasks; i++ {
		id, err := board.TaskAdd(pdir, fmt.Sprintf("任务%d", i), "", nil, "", "", "tester", topic, false)
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}
	return pdir, ids
}

func TestDiscussAsyncNoBucketEffectAndAutoProgress(t *testing.T) {
	makeFakeBins(t, "claude", "codex", "qodercli", "dsh", "opencode", "pi")
	app, out, errb, _ := newTestApp(t, "异步黑板任务池\n")
	pdir, ids := seedAsyncTopic(t, app, "asyncmain", 3)

	b2Started := make(chan struct{})
	fastSecond := make(chan struct{})
	var startOnce, secondOnce sync.Once
	var b2TimedOut atomic.Bool
	var mu sync.Mutex
	calls := map[string]int{}
	var prompts []string

	hookRunAsk(t, func(a *App, opts AskOpts) int {
		topic := opts.Topic
		isB1 := strings.Contains(topic, ".b1-")
		isB2 := strings.Contains(topic, ".b2-")
		mu.Lock()
		calls[topic]++
		n := calls[topic]
		prompts = append(prompts, opts.Msg)
		mu.Unlock()
		if isB1 && n == 1 {
			select {
			case <-b2Started:
			case <-time.After(3 * time.Second):
			}
		}
		if isB2 && n == 1 {
			startOnce.Do(func() { close(b2Started) })
			select {
			case <-fastSecond:
			case <-time.After(3 * time.Second):
				b2TimedOut.Store(true)
			}
		}
		if isB1 && n == 2 {
			secondOnce.Do(func() { close(fastSecond) })
		}
		fmt.Fprintf(opts.Out, "done by %s call %d\n", topic, n)
		return 0
	})

	rc := app.cmdDiscuss([]string{"qoder", "-n", "2", "--rounds", "2", "--parallel", "2", "--async", "--from", "asyncmain"})
	if rc != 0 {
		t.Fatalf("async discuss rc=%d stderr=%s", rc, errb.String())
	}
	if b2TimedOut.Load() {
		t.Fatalf("slow worker waited for fast worker -> wave barrier (桶效应) still present")
	}
	mu.Lock()
	totalCalls := 0
	b1Calls, b2Calls := 0, 0
	for topic, n := range calls {
		totalCalls += n
		if strings.Contains(topic, ".b1-") {
			b1Calls += n
		}
		if strings.Contains(topic, ".b2-") {
			b2Calls += n
		}
	}
	mu.Unlock()
	if totalCalls != 3 || b1Calls < 2 || b2Calls < 1 {
		t.Fatalf("expected fast worker to drain extra tasks without barrier: total=%d b1=%d b2=%d", totalCalls, b1Calls, b2Calls)
	}
	for _, p := range prompts {
		if !strings.Contains(p, "异步任务池") || !strings.Contains(p, "已认领任务 T#") {
			t.Fatalf("async prompt missing task/pool context:\n%s", p)
		}
	}
	counts, tasks, err := board.TaskList(pdir, "", nil, "")
	if err != nil {
		t.Fatal(err)
	}
	if counts["proved"] != 3 || counts["open"] != 0 {
		t.Fatalf("tasks should be auto-proved: counts=%v", counts)
	}
	seenIDs := map[int]bool{}
	for _, task := range tasks {
		seenIDs[task.ID] = true
		if task.Status != "proved" || !strings.Contains(task.Result, "done by ") {
			t.Fatalf("auto progress not recorded: %+v", task)
		}
	}
	for _, id := range ids {
		if !seenIDs[id] {
			t.Fatalf("task T#%d missing", id)
		}
	}
	report := findReport(t, pdir, "discuss")
	if !strings.Contains(report, "# Discuss 汇总：主话题=asyncmain（2 路 × 最多 2 轮）") ||
		!strings.Contains(report, "Async ") || !strings.Contains(report, "proved=3") {
		t.Fatalf("unexpected async report:\n%s", report)
	}
	if !strings.Contains(out.String(), "# Discuss 汇总：") {
		t.Fatalf("stdout should head the report:\n%s", out.String())
	}
}

func TestDiscussAsyncSeedingSelfDoneRoundsAndRetry(t *testing.T) {
	makeFakeBins(t, "claude", "codex", "qodercli", "dsh", "opencode", "pi")

	t.Run("seed-and-self-done", func(t *testing.T) {
		app, _, errb, _ := newTestApp(t, "自动播种任务\n")
		work := t.TempDir()
		makeTopic(t, app.Cfg, "seedmain", "qoder", "sid-seed", work)
		pdir := app.Cfg.TopicDir("seedmain")
		_, _ = board.TaskAdd(pdir, "预先任务1", "", nil, "", "", "tester", "seedmain", false)
		_, _ = board.TaskAdd(pdir, "预先任务2", "", nil, "", "", "tester", "seedmain", false)
		idRe := regexp.MustCompile(`已认领任务 T#(\d+)`)
		var mu sync.Mutex
		selfDone := false
		hookRunAsk(t, func(a *App, opts AskOpts) int {
			m := idRe.FindStringSubmatch(opts.Msg)
			if m == nil {
				t.Errorf("task id missing in prompt")
				return 1
			}
			var id int
			fmt.Sscanf(m[1], "%d", &id)
			mu.Lock()
			doSelf := !selfDone
			if doSelf {
				selfDone = true
			}
			mu.Unlock()
			if doSelf {
				if _, err := board.TaskUpdate(pdir, id, "proved", opts.Topic, "self-done", "seedmain", work); err != nil {
					t.Errorf("self TaskUpdate failed: %v", err)
				}
				fmt.Fprintln(opts.Out, "self done")
				return 0
			}
			fmt.Fprintf(opts.Out, "auto result T#%d\n", id)
			return 0
		})
		rc := app.cmdDiscuss([]string{"qoder", "-n", "2", "--rounds", "1", "--parallel", "2", "--async", "--from", "seedmain"})
		if rc != 0 {
			t.Fatalf("rc=%d stderr=%s", rc, errb.String())
		}
		counts, tasks, _ := board.TaskList(pdir, "", nil, "")
		if counts["proved"] != 2 || counts["open"] != 0 {
			t.Fatalf("tasks not finalised: %v", counts)
		}
		results := []string{tasks[0].Result, tasks[1].Result}
		if !(results[0] == "self-done" || results[1] == "self-done") {
			t.Fatalf("self-done result should be preserved: %v", results)
		}
		if !strings.Contains(results[0]+results[1], "auto result T#") {
			t.Fatalf("auto progress result missing: %v", results)
		}
	})

	t.Run("seed-from-roles-and-rounds-bound", func(t *testing.T) {
		app, out, errb, _ := newTestApp(t, "纯文本自动播种\n")
		var calls int32
		hookRunAsk(t, func(a *App, opts AskOpts) int {
			atomic.AddInt32(&calls, 1)
			time.Sleep(15 * time.Millisecond)
			fmt.Fprintf(opts.Out, "ok\n")
			return 0
		})
		rc := app.cmdDiscuss([]string{"qoder", "-n", "2", "--rounds", "2", "--parallel", "2", "--async"})
		if rc != 0 {
			t.Fatalf("rc=%d stderr=%s", rc, errb.String())
		}
		root := discussRootFromErr(t, errb.String())
		counts, tasks, _ := board.TaskList(app.Cfg.TopicDir(root), "", nil, "")
		// Two seeded tasks, each worker max 2 rounds -> both drained quickly.
		if len(tasks) != 2 || counts["proved"] != 2 {
			t.Fatalf("expected 2 seeded tasks proved, got %v %+v", counts, tasks)
		}
		if !strings.Contains(out.String(), "# Discuss 汇总：") {
			t.Fatalf("missing async report:\n%s", out.String())
		}

		// Max rounds caps how many tasks each worker can process.
		app2, _, errb2, _ := newTestApp(t, "轮次上限\n")
		pdir := app2.Cfg.TopicDir("boundmain")
		work := t.TempDir()
		makeTopic(t, app2.Cfg, "boundmain", "qoder", "sid-bound", work)
		for i := 0; i < 5; i++ {
			if _, err := board.TaskAdd(pdir, fmt.Sprintf("T%d", i), "", nil, "", "", "tester", "boundmain", false); err != nil {
				t.Fatal(err)
			}
		}
		atomic.StoreInt32(&calls, 0)
		hookRunAsk(t, func(a *App, opts AskOpts) int {
			atomic.AddInt32(&calls, 1)
			fmt.Fprintf(opts.Out, "ok\n")
			return 0
		})
		rc2 := app2.cmdDiscuss([]string{"qoder", "-n", "2", "--rounds", "1", "--parallel", "2", "--async", "--from", "boundmain"})
		if rc2 != 0 {
			t.Fatalf("rc=%d stderr=%s", rc2, errb2.String())
		}
		if n := atomic.LoadInt32(&calls); n != 2 {
			t.Fatalf("rounds=1 bound should process at most 2 tasks, got %d calls", n)
		}
		counts2, _, _ := board.TaskList(pdir, "", nil, "")
		if counts2["proved"] != 2 || counts2["open"] != 3 {
			t.Fatalf("unexpected bound task counts: %v", counts2)
		}
	})

	t.Run("failure-auto-reopens-and-retries", func(t *testing.T) {
		app, _, errb, _ := newTestApp(t, "失败重试\n")
		pdir, _ := seedAsyncTopic(t, app, "retrymain", 1)
		var calls int32
		hookRunAsk(t, func(a *App, opts AskOpts) int {
			n := atomic.AddInt32(&calls, 1)
			if n == 1 {
				fmt.Fprintln(opts.Err, "first attempt failed")
				return 2
			}
			fmt.Fprintln(opts.Out, "second attempt ok")
			return 0
		})
		rc := app.cmdDiscuss([]string{"qoder", "-n", "2", "--rounds", "2", "--parallel", "2", "--async", "--from", "retrymain"})
		if rc != 0 {
			t.Fatalf("rc=%d stderr=%s", rc, errb.String())
		}
		if n := atomic.LoadInt32(&calls); n != 2 {
			t.Fatalf("expected one failed + one retried call, got %d", n)
		}
		counts, tasks, _ := board.TaskList(pdir, "", nil, "")
		if counts["proved"] != 1 || counts["open"] != 0 {
			t.Fatalf("retried task should be proved: %v %+v", counts, tasks)
		}
	})
}

func TestVerifyCmdProtectAndState(t *testing.T) {
	app, out, errb, _ := newTestApp(t, "")
	work := t.TempDir()
	tdir := makeTopic(t, app.Cfg, "vcmd", "qoder", "sid-vcmd", work)

	_ = os.WriteFile(filepath.Join(work, "hello.txt"), []byte("hi"), 0o644)
	rc := app.cmdVerify([]string{"vcmd", "--cmd", "cat hello.txt", "--scope", "testscope"})
	if rc != 0 {
		t.Fatalf("rc=%d stderr=%s stdout=%s", rc, errb.String(), out.String())
	}
	if !strings.Contains(out.String(), "PASS（第 1 轮，cmd=ok）") {
		t.Fatalf("unexpected pass output: %s", out.String())
	}
	if st := store.StateRead(tdir); st == nil || st.Status != "verified" {
		t.Fatalf("unexpected state: %+v", st)
	}
	if _, err := os.Stat(filepath.Join(tdir, "verified")); err != nil {
		t.Fatalf("verified marker missing: %v", err)
	}
	vlog, _ := os.ReadFile(filepath.Join(tdir, "verify.log"))
	if !strings.Contains(string(vlog), "=== [verify round 1] cmd: cat hello.txt") || !strings.Contains(string(vlog), "hi") {
		t.Fatalf("verify.log missing command trace:\n%s", vlog)
	}
	read, _ := board.Read(tdir, board.ReadOpts{Kind: "verify"})
	if len(read.Entries) != 1 || !strings.Contains(read.Entries[0].Body, "PASS vcmd：") {
		t.Fatalf("missing PASS board post: %+v", read.Entries)
	}

	// Failure path.
	out.Reset()
	errb.Reset()
	rc = app.cmdVerify([]string{"vcmd", "--cmd", "echo boom >&2; exit 3", "--scope", "testscope"})
	if rc != 2 {
		t.Fatalf("expected rc=2, got %d", rc)
	}
	if !strings.Contains(out.String(), "FAIL（第 1 轮，命令失败 rc=3）：") || !strings.Contains(out.String(), "boom") {
		t.Fatalf("unexpected fail output: %s", out.String())
	}
	if st := store.StateRead(tdir); st == nil || st.Status != "needs_you" || st.LastRC != 2 {
		t.Fatalf("unexpected failure state: %+v", st)
	}

	// Protect gate: prefix-similar directory must not be flagged, protected path must be blocked.
	repo := t.TempDir()
	os.MkdirAll(filepath.Join(repo, "tests"), 0o755)
	os.MkdirAll(filepath.Join(repo, "tests-backup"), 0o755)
	os.WriteFile(filepath.Join(repo, "tests", "test_ok.py"), []byte("assert True\n"), 0o644)
	os.WriteFile(filepath.Join(repo, "tests-backup", "note.txt"), []byte("bak\n"), 0o644)
	runGitT(t, repo, "init", "-q")
	runGitT(t, repo, "add", ".")
	runGitT(t, repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init")
	tdir2 := makeTopic(t, app.Cfg, "vprotect", "qoder", "sid-vprot", repo)

	os.WriteFile(filepath.Join(repo, "tests-backup", "note.txt"), []byte("updated bak\n"), 0o644)
	out.Reset()
	errb.Reset()
	rc = app.cmdVerify([]string{"vprotect", "--protect", "tests", "--cmd", "echo CMD_OK", "--scope", "testscope"})
	if rc != 0 {
		t.Fatalf("protect false positive: rc=%d out=%s err=%s", rc, out.String(), errb.String())
	}
	os.WriteFile(filepath.Join(repo, "tests", "test_ok.py"), []byte("assert True # weakened\n"), 0o644)
	out.Reset()
	errb.Reset()
	rc = app.cmdVerify([]string{"vprotect", "--protect", "tests", "--cmd", "echo SHOULD_NOT_PASS", "--scope", "testscope"})
	if rc != 2 || !strings.Contains(out.String(), "受保护验收路径被修改（--protect tests），拒绝放行：") || !strings.Contains(out.String(), "tests/test_ok.py") {
		t.Fatalf("protect violation not blocked: rc=%d out=%s err=%s", rc, out.String(), errb.String())
	}
	if strings.Contains(out.String(), "SHOULD_NOT_PASS") {
		t.Fatalf("protected failure must skip cmd execution: %s", out.String())
	}
	if st := store.StateRead(tdir2); st == nil || st.Status != "needs_you" {
		t.Fatalf("unexpected protect state: %+v", st)
	}
}

func TestVerifyReviewRubricAndModel(t *testing.T) {
	app, out, errb, _ := newTestApp(t, "")
	work := t.TempDir()
	tdir := makeTopic(t, app.Cfg, "vreview", "claude", "sid-rev", work)
	os.WriteFile(filepath.Join(tdir, "task"), []byte("实现功能X\n"), 0o644)

	binDir := t.TempDir()
	callsFile := filepath.Join(t.TempDir(), "calls.log")
	writeExecutable(t, binDir, "codex", `#!/usr/bin/env bash
printf '%s\n' "$*" >> "$TEST_CALLS"
if [[ "${FAKE_VERDICT:-PASS}" == "PASS" ]]; then
  echo '{"type":"thread.started","thread_id":"01a2120a-9999-8888-7777-666655554444"}'
  echo '{"type":"item.completed","item":{"type":"agent_message","text":"VERDICT: PASS\n- ok"}}'
else
  echo '{"type":"thread.started","thread_id":"01a2120a-9999-8888-7777-666655554445"}'
  echo '{"type":"item.completed","item":{"type":"agent_message","text":"VERDICT: FAIL\n- missing check"}}'
fi
`)
	t.Setenv("PATH", binDir+":"+os.Getenv("PATH"))
	t.Setenv("TEST_CALLS", callsFile)
	t.Setenv("FAKE_VERDICT", "PASS")

	rc := app.cmdVerify([]string{"vreview", "--review", "codex", "--model", "cli/model#low", "--scope", "testscope"})
	if rc != 0 {
		t.Fatalf("review PASS rc=%d stderr=%s stdout=%s", rc, errb.String(), out.String())
	}
	if !strings.Contains(out.String(), "review(codex)=PASS") || !strings.Contains(out.String(), "VERDICT: PASS") {
		t.Fatalf("unexpected review pass output: %s", out.String())
	}
	calls, _ := os.ReadFile(callsFile)
	callStr := string(calls)
	if !strings.Contains(callStr, "-s read-only") || !strings.Contains(callStr, "-m cli/model") || !strings.Contains(callStr, "实现功能X") {
		t.Fatalf("review call missing flags/prompt: %s", callStr)
	}
	if _, err := os.Stat(filepath.Join(tdir, "verify", "r1-codex.log")); err != nil {
		t.Fatalf("review raw log missing: %v", err)
	}
	entries, _ := os.ReadDir(filepath.Join(tdir, "raw"))
	if len(entries) != 0 {
		t.Fatalf("review must not pollute topic raw turns, got %v", entries)
	}

	// FAIL verdict.
	t.Setenv("FAKE_VERDICT", "FAIL")
	out.Reset()
	errb.Reset()
	rc = app.cmdVerify([]string{"vreview", "--review", "codex", "--scope", "testscope"})
	if rc != 2 || !strings.Contains(out.String(), "独立复核未通过") || !strings.Contains(out.String(), "VERDICT: FAIL") {
		t.Fatalf("review FAIL rc=%d out=%s err=%s", rc, out.String(), errb.String())
	}

	// Rubric from file is injected into reviewer prompt.
	t.Setenv("FAKE_VERDICT", "PASS")
	rubricFile := filepath.Join(t.TempDir(), "rubric.md")
	os.WriteFile(rubricFile, []byte("- 结论必须附文件行号\n- 需列出回滚方案\n"), 0o644)
	os.Remove(callsFile)
	out.Reset()
	errb.Reset()
	rc = app.cmdVerify([]string{"vreview", "--review", "codex", "--rubric", "@" + rubricFile, "--scope", "testscope"})
	if rc != 0 {
		t.Fatalf("rubric review rc=%d out=%s err=%s", rc, out.String(), errb.String())
	}
	calls, _ = os.ReadFile(callsFile)
	if !strings.Contains(string(calls), "需列出回滚方案") || !strings.Contains(string(calls), "## 核查细则") {
		t.Fatalf("rubric not injected: %s", calls)
	}
}

func TestVerifyFixLoopAndCircuitBreaker(t *testing.T) {
	t.Run("fix-then-pass", func(t *testing.T) {
		app, out, errb, _ := newTestApp(t, "")
		work := t.TempDir()
		tdir := makeTopic(t, app.Cfg, "vfix", "codex", "sid-fix", work)
		var mu sync.Mutex
		var fixOpts []AskOpts
		hookRunAsk(t, func(a *App, opts AskOpts) int {
			mu.Lock()
			fixOpts = append(fixOpts, opts)
			mu.Unlock()
			if opts.Readonly || opts.Model != "" {
				t.Errorf("fix call leaked readonly=%v model=%q", opts.Readonly, opts.Model)
			}
			os.WriteFile(filepath.Join(work, "ok.flag"), []byte("fixed\n"), 0o644)
			fmt.Fprintln(opts.Out, "fixed")
			return 0
		})
		rc := app.cmdVerify([]string{"vfix", "--cmd", "test -f ok.flag", "--fix", "1", "--scope", "testscope"})
		if rc != 0 {
			t.Fatalf("fix-then-pass rc=%d stderr=%s stdout=%s", rc, errb.String(), out.String())
		}
		if len(fixOpts) != 1 {
			t.Fatalf("expected 1 fix call, got %d", len(fixOpts))
		}
		if fixOpts[0].Topic != "vfix" || !fixOpts[0].Wait || fixOpts[0].Scope != "testscope" {
			t.Fatalf("unexpected fix opts: %+v", fixOpts[0])
		}
		if !strings.Contains(fixOpts[0].Msg, "[验证未通过，请修复] 第 1 轮验证失败") {
			t.Fatalf("fix message missing header: %s", fixOpts[0].Msg)
		}
		if !strings.Contains(out.String(), "PASS（第 2 轮，cmd=ok）") {
			t.Fatalf("unexpected final output: %s", out.String())
		}
		if st := store.StateRead(tdir); st == nil || st.Status != "verified" {
			t.Fatalf("unexpected state: %+v", st)
		}
	})

	t.Run("review-fix-circuit-breaker-no-readonly-leak", func(t *testing.T) {
		app, out, errb, _ := newTestApp(t, "")
		work := t.TempDir()
		tdir := makeTopic(t, app.Cfg, "vbreak", "codex", "sid-break", work)
		binDir := t.TempDir()
		callsFile := filepath.Join(t.TempDir(), "review-calls.log")
		writeExecutable(t, binDir, "codex", `#!/usr/bin/env bash
printf '%s' "$*" | tr '\n' ' ' >> "$TEST_CALLS"
echo '' >> "$TEST_CALLS"
echo '{"type":"thread.started","thread_id":"01a2120a-4848-4848-4848-000000000002"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"VERDICT: FAIL\n- same root cause"}}'
`)
		t.Setenv("PATH", binDir+":"+os.Getenv("PATH"))
		t.Setenv("TEST_CALLS", callsFile)
		var mu sync.Mutex
		var fixCalls []AskOpts
		hookRunAsk(t, func(a *App, opts AskOpts) int {
			mu.Lock()
			fixCalls = append(fixCalls, opts)
			mu.Unlock()
			if opts.Readonly || opts.Model != "" {
				t.Errorf("fix call leaked readonly=%v model=%q", opts.Readonly, opts.Model)
			}
			fmt.Fprintln(opts.Out, "fixed attempt")
			return 0
		})
		rc := app.cmdVerify([]string{"vbreak", "--review", "codex", "--fix", "3", "--model", "cli/override#high", "--scope", "testscope"})
		if rc != 2 {
			t.Fatalf("circuit breaker should return 2, got %d (out=%s err=%s)", rc, out.String(), errb.String())
		}
		if len(fixCalls) != 1 {
			t.Fatalf("circuit breaker should allow only 1 fix call, got %d", len(fixCalls))
		}
		if !strings.Contains(errb.String(), "连续 2 轮出现相同失败，自动熔断停止 --fix 并交回人工") {
			t.Fatalf("missing circuit-breaker notice: %s", errb.String())
		}
		if !strings.Contains(out.String(), "（连续 2 轮相同报错，已自动熔断停止回炉）") {
			t.Fatalf("missing circuit-breaker marker: %s", out.String())
		}
		reviewCalls, _ := os.ReadFile(callsFile)
		lines := strings.Split(strings.TrimSpace(string(reviewCalls)), "\n")
		if len(lines) != 2 {
			t.Fatalf("expected 2 review calls (rounds 1 and 2), got %d: %s", len(lines), reviewCalls)
		}
		if !strings.Contains(lines[0], "-s read-only") || !strings.Contains(lines[0], "-m cli/override") {
			t.Fatalf("review call flags missing: %s", lines[0])
		}
		if st := store.StateRead(tdir); st == nil || st.Status != "needs_you" {
			t.Fatalf("unexpected circuit-breaker state: %+v", st)
		}
	})

	t.Run("fix-call-failure", func(t *testing.T) {
		app, out, errb, _ := newTestApp(t, "")
		work := t.TempDir()
		makeTopic(t, app.Cfg, "vfixfail", "codex", "sid-vff", work)
		var n int32
		hookRunAsk(t, func(a *App, opts AskOpts) int {
			atomic.AddInt32(&n, 1)
			return 2
		})
		rc := app.cmdVerify([]string{"vfixfail", "--cmd", "exit 1", "--fix", "2", "--scope", "testscope"})
		if rc != 2 || !strings.Contains(out.String(), "（自动回炉调用失败）") {
			t.Fatalf("fix-call failure rc=%d out=%s err=%s", rc, out.String(), errb.String())
		}
		if atomic.LoadInt32(&n) != 1 {
			t.Fatalf("expected 1 fix attempt before break, got %d", n)
		}
	})
}

func TestVerifyValidationErrors(t *testing.T) {
	makeFakeBins(t, "claude", "codex", "qodercli", "dsh", "opencode", "pi")
	cases := []struct {
		args []string
		want string
	}{
		{[]string{}, "verify 需要话题或分支名"},
		{[]string{"bad/topic"}, "话题名只能用字母、数字、点、下划线、连字符"},
		{[]string{"missing", "--cmd", "true"}, "话题不存在或尚未建成会话：missing"},
		{[]string{"missing", "--fix", "abc"}, "--fix 必须是非负整数：abc"},
		{[]string{"missing", "--rubric", "@/no/such/file"}, "--rubric 文件不存在：/no/such/file"},
		{[]string{"missing", "--bogus"}, "未知参数：--bogus"},
		{[]string{"missing", "--cmd"}, "--cmd 需要参数"},
	}
	for _, tc := range cases {
		app, _, errb, _ := newTestApp(t, "")
		rc := app.cmdVerify(tc.args)
		if rc != 1 || !strings.Contains(errb.String(), tc.want) {
			t.Fatalf("args %v: rc=%d stderr=%q want %q", tc.args, rc, errb.String(), tc.want)
		}
	}
}

func TestDiscussAsyncDynamicTaskSplitNoEarlyExit(t *testing.T) {
	makeFakeBins(t, "claude", "codex", "qodercli", "dsh", "opencode", "pi")
	t.Setenv("PEER_DISCUSS_STAGGER", "0")
	app, out, errb, _ := newTestApp(t, "动态拆任务测试\n")
	work := t.TempDir()
	pdir := makeTopic(t, app.Cfg, "root-split", "qoder", "sid-rs", work)

	// Only 1 initial task for 3 workers: the other 2 workers must stay alive
	// while worker 1 splits T#1 into 2 subtasks instead of exiting on ErrConflict.
	t1, err := board.TaskAdd(pdir, "总任务", "先拆分再并行攻关", nil, "", "", "user", "root-split", false)
	if err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	seenWorkers := map[string]int{}
	var splitOnce sync.Once
	hookRunAsk(t, func(a *App, opts AskOpts) int {
		mu.Lock()
		seenWorkers[opts.Topic]++
		mu.Unlock()
		didSplit := false
		splitOnce.Do(func() {
			didSplit = true
			// Sleep long enough for the 2 idle workers to hit ErrConflict >= 3 times.
			time.Sleep(180 * time.Millisecond)
			if _, serr := board.TaskSplit(pdir, t1, []board.SplitItem{
				{Title: "子任务A", Body: "前半"},
				{Title: "子任务B", Body: "后半"},
			}, opts.Topic, "root-split"); serr != nil {
				t.Errorf("TaskSplit failed: %v", serr)
			}
			fmt.Fprintln(opts.Out, "已拆分 T#1")
		})
		if didSplit {
			return 0
		}
		time.Sleep(80 * time.Millisecond)
		fmt.Fprintf(opts.Out, "done by %s\n", opts.Topic)
		return 0
	})

	rc := app.cmdDiscuss([]string{"qoder", "-n", "3", "--async", "--rounds", "4", "--parallel", "3", "--from", "root-split", "--scope", "Ssplit"})
	if rc != 0 {
		t.Fatalf("rc=%d out=%s err=%s", rc, out.String(), errb.String())
	}
	counts, _, err := board.TaskList(pdir, "", nil, "")
	if err != nil {
		t.Fatal(err)
	}
	if counts["split"] != 1 || counts["proved"] != 2 || counts["open"] != 0 || counts["claimed"] != 0 {
		t.Fatalf("unexpected task counts after dynamic split: %v", counts)
	}
	if len(seenWorkers) < 2 {
		t.Fatalf("idle workers exited prematurely; only %d worker(s) ran: %v", len(seenWorkers), seenWorkers)
	}
}

func TestDiscussAsyncContextCancelGraceful(t *testing.T) {
	makeFakeBins(t, "claude", "codex", "qodercli", "dsh", "opencode", "pi")
	t.Setenv("PEER_DISCUSS_STAGGER", "0")
	app, _, _, _ := newTestApp(t, "")
	work := t.TempDir()
	pdir := makeTopic(t, app.Cfg, "root-cancel", "qoder", "sid-rc", work)
	for i := 1; i <= 3; i++ {
		if _, err := board.TaskAdd(pdir, fmt.Sprintf("任务%d", i), "长任务", nil, "", "", "user", "root-cancel", false); err != nil {
			t.Fatal(err)
		}
	}

	ctx, cancel := context.WithCancel(context.Background())
	var started int32
	hookRunAsk(t, func(a *App, opts AskOpts) int {
		if opts.Ctx == nil {
			t.Errorf("expected non-nil Ctx passed into runAsk")
		}
		if atomic.AddInt32(&started, 1) == 1 {
			go func() {
				time.Sleep(40 * time.Millisecond)
				cancel()
			}()
		}
		select {
		case <-opts.Ctx.Done():
			return 143
		case <-time.After(3 * time.Second):
			return 0
		}
	})

	dctx := &mvDiscussCtx{
		a:           app,
		sigCtx:      ctx,
		from:        "root-cancel",
		pdir:        pdir,
		cwd:         work,
		scope:       "Scancel",
		k:           2,
		optRounds:   3,
		optTimeout:  30,
		effParallel: 2,
		branches: []mvDiscBranch{
			{name: "root-cancel.b1-p01", dir: app.topicDir("root-cancel.b1-p01"), cwd: work, tag: "p01", agent: "qoder"},
			{name: "root-cancel.b2-p02", dir: app.topicDir("root-cancel.b2-p02"), cwd: work, tag: "p02", agent: "qoder"},
		},
	}
	t0 := time.Now()
	_ = dctx.runAsync()
	if dt := time.Since(t0); dt > 1500*time.Millisecond {
		t.Fatalf("runAsync did not stop promptly on ctx cancel: %v", dt)
	}
}

func TestDiscussAsyncSkipsDoomedShortTailTurnAndCapsPerTurnTimeout(t *testing.T) {
	makeFakeBins(t, "claude", "codex", "qodercli", "dsh", "opencode", "pi")
	t.Setenv("PEER_DISCUSS_STAGGER", "0")

	t.Run("skip-tail-under-15s", func(t *testing.T) {
		app, _, _, _ := newTestApp(t, "")
		work := t.TempDir()
		pdir := makeTopic(t, app.Cfg, "root-tail", "qoder", "sid-rt", work)
		if _, err := board.TaskAdd(pdir, "剩余任务", "不应以 1 秒超时空转", nil, "", "", "user", "root-tail", false); err != nil {
			t.Fatal(err)
		}
		var calls int32
		hookRunAsk(t, func(a *App, opts AskOpts) int {
			atomic.AddInt32(&calls, 1)
			return 0
		})
		dctx := &mvDiscussCtx{
			a:             app,
			asyncDeadline: time.Now().Add(5 * time.Second), // < default 15s minAsyncRemain
			from:          "root-tail",
			pdir:          pdir,
			cwd:           work,
			scope:         "Stail",
			k:             2,
			optRounds:     3,
			optTimeout:    60,
			effParallel:   2,
			branches: []mvDiscBranch{
				{name: "root-tail.b1-p01", dir: app.topicDir("root-tail.b1-p01"), cwd: work, tag: "p01", agent: "qoder"},
				{name: "root-tail.b2-p02", dir: app.topicDir("root-tail.b2-p02"), cwd: work, tag: "p02", agent: "qoder"},
			},
		}
		_ = dctx.runAsync()
		if got := atomic.LoadInt32(&calls); got != 0 {
			t.Fatalf("expected 0 doomed turns when <15s remain, got %d", got)
		}
		counts, _, err := board.TaskList(pdir, "", nil, "")
		if err != nil || counts["open"] != 1 {
			t.Fatalf("task should remain cleanly open, counts=%v err=%v", counts, err)
		}
	})

	t.Run("per-turn-timeout-semantics", func(t *testing.T) {
		app, _, _, _ := newTestApp(t, "")
		work := t.TempDir()
		pdir := makeTopic(t, app.Cfg, "root-pt", "qoder", "sid-rpt", work)
		if _, err := board.TaskAdd(pdir, "单任务", "验证单轮超时", nil, "", "", "user", "root-pt", false); err != nil {
			t.Fatal(err)
		}
		var gotTimeout int32
		hookRunAsk(t, func(a *App, opts AskOpts) int {
			atomic.StoreInt32(&gotTimeout, int32(opts.TimeoutSec))
			fmt.Fprintln(opts.Out, "ok")
			return 0
		})
		dctx := &mvDiscussCtx{
			a:           app,
			from:        "root-pt",
			pdir:        pdir,
			cwd:         work,
			scope:       "Spt",
			k:           1,
			optRounds:   3,
			optTimeout:  45, // per-turn=45s, total pool=135s
			effParallel: 1,
			branches: []mvDiscBranch{
				{name: "root-pt.b1-p01", dir: app.topicDir("root-pt.b1-p01"), cwd: work, tag: "p01", agent: "qoder"},
			},
		}
		_ = dctx.runAsync()
		if got := atomic.LoadInt32(&gotTimeout); got != 45 {
			t.Fatalf("expected per-turn TimeoutSec=45 (not 135), got %d", got)
		}
	})

	t.Run("diamond-dag-dependency-pipeline", func(t *testing.T) {
		app, _, _, _ := newTestApp(t, "")
		work := t.TempDir()
		pdir := makeTopic(t, app.Cfg, "root-dag", "qoder", "sid-rdag", work)

		// Diamond DAG: T1 -> {T2, T3} -> T4
		t1, err := board.TaskAddDeps(pdir, "T1_SPEC", "契约设计", nil, nil, "", "", "coord", "root-dag", false)
		if err != nil {
			t.Fatal(err)
		}
		t2, err := board.TaskAddDeps(pdir, "T2_BACKEND", "后端实现", nil, []int{t1}, "", "", "coord", "root-dag", false)
		if err != nil {
			t.Fatal(err)
		}
		t3, err := board.TaskAddDeps(pdir, "T3_FRONTEND", "前端实现", nil, []int{t1}, "", "", "coord", "root-dag", false)
		if err != nil {
			t.Fatal(err)
		}
		t4, err := board.TaskAddDeps(pdir, "T4_INTEGRATION", "集成联调", nil, []int{t2, t3}, "", "", "coord", "root-dag", false)
		if err != nil {
			t.Fatal(err)
		}

		var seqMu sync.Mutex
		var events []string
		hookRunAsk(t, func(a *App, opts AskOpts) int {
			// Identify the specifically claimed task from the prompt's first line
			// ("...已认领任务 T#N：<title>..."), ignoring the task-pool snapshot lower down.
			head := strings.SplitN(opts.Msg, "\n", 2)[0]
			tag := ""
			for _, tok := range []string{"T1_SPEC", "T2_BACKEND", "T3_FRONTEND", "T4_INTEGRATION"} {
				if strings.Contains(head, tok) {
					tag = tok
					break
				}
			}
			seqMu.Lock()
			events = append(events, "start:"+tag)
			seqMu.Unlock()
			time.Sleep(80 * time.Millisecond)
			seqMu.Lock()
			events = append(events, "end:"+tag)
			seqMu.Unlock()
			fmt.Fprintf(opts.Out, "done %s\n", tag)
			return 0
		})

		dctx := &mvDiscussCtx{
			a:           app,
			from:        "root-dag",
			pdir:        pdir,
			cwd:         work,
			scope:       "Sdag",
			k:           3,
			optRounds:   4,
			optTimeout:  30,
			effParallel: 3,
			branches: []mvDiscBranch{
				{name: "root-dag.b1-w1", dir: app.topicDir("root-dag.b1-w1"), cwd: work, tag: "w1", agent: "qoder"},
				{name: "root-dag.b2-w2", dir: app.topicDir("root-dag.b2-w2"), cwd: work, tag: "w2", agent: "qoder"},
				{name: "root-dag.b3-w3", dir: app.topicDir("root-dag.b3-w3"), cwd: work, tag: "w3", agent: "qoder"},
			},
		}
		_ = dctx.runAsync()

		counts, tasks, err := board.TaskList(pdir, "", nil, "")
		if err != nil {
			t.Fatal(err)
		}
		if counts["proved"] != 4 || len(tasks) != 4 {
			t.Fatalf("expected all 4 diamond DAG tasks proved, counts=%v events=%v", counts, events)
		}
		idxOf := func(ev string) int {
			for i, s := range events {
				if s == ev {
					return i
				}
			}
			return -1
		}
		if !(idxOf("end:T1_SPEC") < idxOf("start:T2_BACKEND") &&
			idxOf("end:T1_SPEC") < idxOf("start:T3_FRONTEND") &&
			idxOf("end:T2_BACKEND") < idxOf("start:T4_INTEGRATION") &&
			idxOf("end:T3_FRONTEND") < idxOf("start:T4_INTEGRATION")) {
			t.Fatalf("DAG topological ordering violated! events=%v (t1=%d t2=%d t3=%d t4=%d)", events, t1, t2, t3, t4)
		}
	})
}

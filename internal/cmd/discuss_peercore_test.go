package cmd

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/exposir/agent-peer/internal/board"
	"github.com/exposir/agent-peer/internal/store"
	"github.com/exposir/agent-peer/pkg/peercore/orchestrator"
)

func TestDiscussAsyncPeerCoreDAGUnlockMailWakeupAndTeamSynthesis(t *testing.T) {
	home := t.TempDir()
	work := t.TempDir()
	t.Setenv("PEER_HOME", home)
	cfg := store.LoadConfig()
	cfg.MaxParallel = 4
	root := "pc-root"
	pdir := filepath.Join(home, "topics", root)
	if err := os.MkdirAll(filepath.Join(pdir, "raw"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := store.MetaWrite(pdir, "claude", "anchor", work); err != nil {
		t.Fatal(err)
	}

	t1, err := board.TaskAdd(pdir, "Build core", "step 1", nil, "", "", "coord", root, false)
	if err != nil {
		t.Fatal(err)
	}
	t2, err := board.TaskAddDeps(pdir, "Verify core", "step 2", nil, []int{t1}, "", "", "coord", root, false)
	if err != nil {
		t.Fatal(err)
	}

	bLead := root + ".b1-lead"
	bDev := root + ".b2-dev"
	bRev := root + ".b3-rev"
	for _, b := range []string{bLead, bDev, bRev} {
		if err := os.MkdirAll(filepath.Join(home, "topics", b, "raw"), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	var mu sync.Mutex
	var devPostSeq int
	var devMailWoke bool
	var leadSynthRan bool
	var rateLimitedOnce bool
	var ranTasks []int

	origAsk := multiRunAsk
	multiRunAsk = func(_ *App, opts AskOpts) int {
		mu.Lock()
		defer mu.Unlock()
		if opts.Topic == bDev && strings.Contains(opts.Msg, "当前认领任务 T#1") && !rateLimitedOnce {
			rateLimitedOnce = true
			return 4 // simulate 429 rate limit -> AIMD backoff retry
		}
		if strings.Contains(opts.Msg, "当前认领任务 T#1") {
			ranTasks = append(ranTasks, t1)
			p, _ := board.AppendPost(pdir, opts.Topic, opts.Topic, "finding", "T1 finished", nil, &t1)
			devPostSeq = p.Seq
			_, _ = board.TaskUpdate(pdir, t1, "proved", opts.Topic, "core built", root, work)
			return 0
		}
		if strings.Contains(opts.Msg, "当前认领任务 T#2") {
			ranTasks = append(ranTasks, t2)
			if devPostSeq > 0 {
				_, _ = board.AppendPost(pdir, opts.Topic, opts.Topic, "critique", "found edge case", &devPostSeq, &t2)
			}
			_, _ = board.TaskUpdate(pdir, t2, "proved", opts.Topic, "verified", root, work)
			return 0
		}
		if strings.Contains(opts.Msg, "信箱热唤醒") && opts.Topic == bDev {
			devMailWoke = true
			_, _ = board.AppendPost(pdir, opts.Topic, opts.Topic, "ack", "fixed edge case", nil, nil)
			return 0
		}
		if strings.Contains(opts.Msg, "组长静默收敛合成") && opts.Topic == bLead {
			leadSynthRan = true
			_, _ = board.AppendPost(pdir, opts.Topic, opts.Topic, "converge", "all verified", nil, nil)
			return 0
		}
		return 0
	}
	defer func() { multiRunAsk = origAsk }()

	var out, errBuf bytes.Buffer
	app := NewApp()
	app.Cfg = cfg
	app.Stdin = strings.NewReader("")
	app.Stdout = &out
	app.Stderr = &errBuf
	dctx := &mvDiscussCtx{
		a:              app,
		sigCtx:         context.Background(),
		asyncDeadline:  time.Now().Add(15 * time.Second),
		minAsyncRemain: 500 * time.Millisecond,
		from:           root,
		pdir:           pdir,
		cwd:            work,
		scope:          "test-scope",
		preamble:       "test peercore orchestration",
		k:              3,
		optRounds:      4,
		optTimeout:     10,
		effParallel:    3,
		mode:           orchestrator.ModeTeam,
		branches: []mvDiscBranch{
			{name: bLead, dir: filepath.Join(home, "topics", bLead), cwd: work, tag: "lead", role: "Lead", agent: "claude"},
			{name: bDev, dir: filepath.Join(home, "topics", bDev), cwd: work, tag: "dev", role: "Dev", agent: "claude"},
			{name: bRev, dir: filepath.Join(home, "topics", bRev), cwd: work, tag: "rev", role: "Rev", agent: "claude"},
		},
	}

	run := dctx.runAsync()
	if run.convergedLabel == "" {
		t.Fatalf("expected convergence, waveLog:\n%s", run.waveLog)
	}
	if !rateLimitedOnce {
		t.Fatalf("expected 429 rate-limit retry path to execute")
	}
	if !devMailWoke {
		t.Fatalf("expected dev worker to be hot-woken by reply_to critique, waveLog:\n%s", run.waveLog)
	}
	if !leadSynthRan {
		t.Fatalf("expected lead single-pass synthesis on quiescence, waveLog:\n%s", run.waveLog)
	}
	if len(ranTasks) != 2 || ranTasks[0] != t1 || ranTasks[1] != t2 {
		t.Fatalf("expected DAG order [1, 2], got %v", ranTasks)
	}
}

func TestDiscussCLIInvalidModeRejected(t *testing.T) {
	home := t.TempDir()
	t.Setenv("PEER_HOME", home)
	var out, errBuf bytes.Buffer
	app := NewApp()
	app.Stdin = strings.NewReader("analyze architecture")
	app.Stdout = &out
	app.Stderr = &errBuf
	rc := app.cmdDiscuss([]string{"--async", "--mode", "bogus", "-n", "2"})
	if rc != 1 || !strings.Contains(errBuf.String(), "--mode") {
		t.Fatalf("expected rc=1 with --mode error, got rc=%d err=%q", rc, errBuf.String())
	}
}

func TestDiscussAsyncSwarmRefutesDownstreamAndWritesForkMeta(t *testing.T) {
	home := t.TempDir()
	work := t.TempDir()
	t.Setenv("PEER_HOME", home)
	cfg := store.LoadConfig()
	cfg.MaxParallel = 2
	root := "swarm-root"
	pdir := filepath.Join(home, "topics", root)
	if err := os.MkdirAll(filepath.Join(pdir, "raw"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := store.MetaWrite(pdir, "claude", "anchor", work); err != nil {
		t.Fatal(err)
	}

	t1, err := board.TaskAdd(pdir, "Root Spec", "", nil, "", "", "coord", root, false)
	if err != nil {
		t.Fatal(err)
	}
	t2, err := board.TaskAddDeps(pdir, "Blocked Child", "", nil, []int{t1}, "", "", "coord", root, false)
	if err != nil {
		t.Fatal(err)
	}

	origAsk := multiRunAsk
	leadCalls := 0
	autonomyCalls := 0
	multiRunAsk = func(_ *App, opts AskOpts) int {
		if strings.Contains(opts.Msg, "## 你的角色（") {
			t.Errorf("discuss prompt must frame work slices rather than role personas, got: %s", opts.Msg)
		}
		if strings.Contains(opts.AppendSystemPrompt, "主观能动性") &&
			strings.Contains(opts.Msg, "高能动性自治") &&
			strings.Contains(opts.Msg, "## 任务切面（") {
			autonomyCalls++
		}
		if strings.Contains(opts.Msg, "组长静默收敛合成") {
			leadCalls++
		}
		if strings.Contains(opts.Msg, "当前认领任务 T#1") {
			_, _ = board.TaskUpdate(pdir, t1, "refuted", opts.Topic, "spec rejected", root, work)
		}
		return 0
	}
	defer func() { multiRunAsk = origAsk }()

	var out, errBuf bytes.Buffer
	app := NewApp()
	app.Cfg = cfg
	app.Stdin = strings.NewReader("@a\ncheck spec\n@b\nverify child\n")
	app.Stdout = &out
	app.Stderr = &errBuf

	rc := app.cmdDiscuss([]string{"claude", "--from", root, "--cwd", work, "--async", "--mode", "swarm", "--readonly", "--rounds", "2"})
	if rc != 0 {
		t.Fatalf("cmdDiscuss swarm failed rc=%d err=%s", rc, errBuf.String())
	}
	if leadCalls != 0 {
		t.Fatalf("swarm mode must execute 0 lead synthesis calls, got %d", leadCalls)
	}
	if autonomyCalls == 0 {
		t.Fatal("expected discuss workers to receive autonomy system prompt and high-agency board instructions")
	}
	row2, _, _, err := board.TaskShow(pdir, t2)
	if err != nil || row2.Status != "refuted" {
		t.Fatalf("expected downstream T#2 auto-refuted, got %+v err=%v", row2, err)
	}
	// Verify fork_meta was persisted for discuss branches with readonly mode.
	fmBytes, err := os.ReadFile(filepath.Join(home, "topics", root+".b1-a", "fork_meta"))
	if err != nil {
		t.Fatalf("expected fork_meta for discuss branch: %v", err)
	}
	fm := string(fmBytes)
	if !strings.Contains(fm, "mode=readonly") || !strings.Contains(fm, "readonly=1") {
		t.Fatalf("unexpected fork_meta content: %q", fm)
	}
	createdLine := ""
	for _, line := range strings.Split(fm, "\n") {
		if strings.HasPrefix(line, "created=") {
			createdLine = strings.TrimPrefix(line, "created=")
		}
	}
	if _, err := time.Parse(time.RFC3339, createdLine); err != nil {
		t.Fatalf("discuss fork_meta missing RFC3339 created: %q (%v)", fm, err)
	}
}

func TestDiscussDeclarativeDiamondDAGMixedSandboxAffinityAndUpstreamHandoff(t *testing.T) {
	home := btSetupHome(t)
	repo := btSetupRepo(t)
	makeFakeBins(t, "claude", "agy")

	var mu sync.Mutex
	var execOrder []string
	var implWorktree string
	var reviewGotUpstream bool
	var reviewModel string
	var reviewReadonly bool
	var implReadonly bool
	var leadSynthRan bool

	origAsk := multiRunAsk
	multiRunAsk = func(_ *App, opts AskOpts) int {
		mu.Lock()
		tag := opts.Tag
		execOrder = append(execOrder, tag)
		if tag == "impl" {
			implWorktree = opts.CWD
			implReadonly = opts.Readonly
			// Satisfy per-node verify:"test -f done.ok" inside @impl's isolated worktree
			_ = os.WriteFile(filepath.Join(opts.CWD, "done.ok"), []byte("ok\n"), 0o644)
			mu.Unlock()
			_, _ = opts.Out.Write([]byte("impl finished with commit abc123"))
			return 0
		}
		if tag == "review" {
			reviewModel = opts.Model
			reviewReadonly = opts.Readonly
			reviewGotUpstream = strings.Contains(opts.Msg, "## 上游依赖产物") &&
				strings.Contains(opts.Msg, implWorktree) &&
				strings.Contains(opts.Msg, "impl finished with commit abc123")
			mu.Unlock()
			_, _ = opts.Out.Write([]byte("VERDICT: PASS"))
			return 0
		}
		if tag == "lead" && strings.Contains(opts.Msg, "组长静默收敛合成") {
			leadSynthRan = true
			mu.Unlock()
			_, _ = opts.Out.Write([]byte("final team synthesis"))
			return 0
		}
		mu.Unlock()
		_, _ = opts.Out.Write([]byte("done " + tag))
		return 0
	}
	defer func() { multiRunAsk = origAsk }()

	graph := strings.Join([]string{
		"@preamble",
		"端到端测试声明式菱形 DAG 编排。",
		"",
		"@audit-a [claude, readonly]",
		"审阅架构层",
		"",
		"@audit-b [agy, readonly]",
		"审阅并发层",
		"",
		`@impl [agy, worktree, after:audit-a,audit-b, verify:"test -f done.ok"]`,
		"基于上游结论在 worktree 实现修复",
		"",
		"@review [claude:group/deepseek1214#max, readonly, after:impl]",
		"异构盲审 @impl 的 worktree 改动",
		"",
		"@lead [agy, readonly]",
		"全员静默后输出最终裁决",
	}, "\n")

	var out, errBuf bytes.Buffer
	app := NewApp()
	app.Cfg = store.LoadConfig()
	app.Cfg.MaxParallel = 4
	app.Stdin = strings.NewReader(graph)
	app.Stdout = &out
	app.Stderr = &errBuf

	// Notice: no --async flag passed; declarative DAG + --mode team auto-switches to peercore/orchestrator.
	rc := app.cmdDiscuss([]string{"--mode", "team", "--cwd", repo, "--scope", "S_DAG", "--rounds", "3", "--timeout", "15"})
	if rc != 0 {
		t.Fatalf("declarative DAG discuss failed rc=%d err=%s", rc, errBuf.String())
	}
	if implWorktree == "" || implWorktree == repo {
		t.Fatalf("expected @impl to run in isolated worktree != %s, got %q", repo, implWorktree)
	}
	if implReadonly {
		t.Fatal("@impl [worktree] must not be readonly")
	}
	if !reviewReadonly {
		t.Fatal("@review [readonly] must be readonly")
	}
	if reviewModel != "group/deepseek1214#max" {
		t.Fatalf("@review model=%q, want group/deepseek1214#max", reviewModel)
	}
	if !reviewGotUpstream {
		t.Fatalf("@review prompt did not receive structured upstream handoff with worktree=%q", implWorktree)
	}
	if !leadSynthRan {
		t.Fatal("expected trailing @lead to execute TriggerLeadSynthesis")
	}
	// Verify strict DAG topological execution order: audit-a & audit-b before impl before review before lead.
	pos := map[string]int{}
	for i, tag := range execOrder {
		if _, seen := pos[tag]; !seen {
			pos[tag] = i
		}
	}
	for _, req := range []string{"audit-a", "audit-b", "impl", "review", "lead"} {
		if _, ok := pos[req]; !ok {
			t.Fatalf("node %q never ran; order=%v", req, execOrder)
		}
	}
	if !(pos["audit-a"] < pos["impl"] && pos["audit-b"] < pos["impl"] && pos["impl"] < pos["review"] && pos["review"] < pos["lead"]) {
		t.Fatalf("DAG execution order violated: %v", execOrder)
	}
	// Confirm home topics contain clean fork_meta for mixed sandbox nodes.
	entries, _ := os.ReadDir(filepath.Join(home, "topics"))
	foundImplWT, foundRevRO := false, false
	for _, e := range entries {
		name := e.Name()
		fm := string(mustReadOrEmpty(filepath.Join(home, "topics", name, "fork_meta")))
		if strings.HasSuffix(name, "-impl") && strings.Contains(fm, "mode=worktree") {
			foundImplWT = true
		}
		if strings.HasSuffix(name, "-review") && strings.Contains(fm, "mode=readonly") && strings.Contains(fm, "readonly=1") {
			foundRevRO = true
		}
	}
	if !foundImplWT || !foundRevRO {
		t.Fatalf("mixed sandbox fork_meta missing: implWT=%v revRO=%v", foundImplWT, foundRevRO)
	}
}

func mustReadOrEmpty(p string) []byte {
	b, _ := os.ReadFile(p)
	return b
}

func TestDiscussGraphValidationRejectsCyclesDuplicatesAndLeadDeps(t *testing.T) {
	cases := []struct {
		name string
		in   string
		mode orchestrator.Mode
		want string
	}{
		{
			name: "cycle",
			in:   "@a [after:b]\ntask a\n@b [after:a]\ntask b\n",
			mode: orchestrator.ModeSwarm,
			want: "存在环路",
		},
		{
			name: "unknown-dep",
			in:   "@a\ntask a\n@b [after:ghost]\ntask b\n",
			mode: orchestrator.ModeSwarm,
			want: "依赖目标不存在",
		},
		{
			name: "duplicate-tag",
			in:   "@audit\ntask 1\n@audit\ntask 2\n",
			mode: orchestrator.ModeSwarm,
			want: "重复角色标签",
		},
		{
			name: "lead-declares-after",
			in:   "@a\ntask a\n@lead [after:a]\nsynth\n",
			mode: orchestrator.ModeTeam,
			want: "无需声明 after",
		},
		{
			name: "dep-on-lead",
			in:   "@lead\nsynth\n@a [after:lead]\ntask a\n",
			mode: orchestrator.ModeTeam,
			want: "不能依赖 team 组长",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, roles, _, err := mvParseDiscussInput(tc.in, 0)
			if err != nil {
				t.Fatalf("unexpected parse err: %v", err)
			}
			_, _, verr := mvValidateAndOrderGraph(roles, tc.mode)
			if verr == nil || !strings.Contains(verr.Error(), tc.want) {
				t.Fatalf("expected error containing %q, got %v", tc.want, verr)
			}
		})
	}
}

func TestDiscussDAGGlobalVerifyModelAndSharedSandboxIsolation(t *testing.T) {
	_ = btSetupHome(t)
	repo := btSetupRepo(t)
	makeFakeBins(t, "claude", "agy")

	var mu sync.Mutex
	var auditModel string
	var implModel string
	var implReadonly bool
	var auditRan, implRan bool

	origAsk := multiRunAsk
	multiRunAsk = func(_ *App, opts AskOpts) int {
		mu.Lock()
		switch opts.Tag {
		case "audit":
			auditRan = true
			auditModel = opts.Model
		case "impl":
			implRan = true
			implModel = opts.Model
			implReadonly = opts.Readonly
			// Satisfy global --verify ONLY at the final node, proving upstream @audit is NOT blocked by global --verify!
			_ = os.WriteFile(filepath.Join(opts.CWD, "final.ok"), []byte("ok\n"), 0o644)
		}
		mu.Unlock()
		_, _ = opts.Out.Write([]byte("ok " + opts.Tag))
		return 0
	}
	defer func() { multiRunAsk = origAsk }()

	graph := strings.Join([]string{
		"@audit [claude, readonly]",
		"只读调研（此时 final.ok 尚未生成）",
		"",
		"@impl [agy, shared, after:audit]",
		"基于调研生成 final.ok",
	}, "\n")

	var out, errBuf bytes.Buffer
	app := NewApp()
	app.Cfg = store.LoadConfig()
	app.Cfg.MaxParallel = 2
	app.Stdin = strings.NewReader(graph)
	app.Stdout = &out
	app.Stderr = &errBuf

	// Global default agent=agy with --model gemini-4-neon-high, global --readonly, global --verify "test -f final.ok":
	// 1) @audit [claude] must NOT receive agy's --model and must NOT fail on global --verify before @impl runs;
	// 2) @impl [agy, shared] must NOT be forced back to readonly by global --readonly.
	rc := app.cmdDiscuss([]string{"agy", "--model", "gemini-4-neon-high", "--readonly", "--verify", "test -f final.ok", "--cwd", repo, "--scope", "S_ISO_DAG", "--rounds", "2", "--timeout", "15"})
	if rc != 0 {
		t.Fatalf("discuss failed rc=%d err=%s", rc, errBuf.String())
	}
	if !auditRan || !implRan {
		t.Fatalf("expected both @audit and @impl to run (global --verify must not deadlock @audit), audit=%v impl=%v", auditRan, implRan)
	}
	if auditModel != "" {
		t.Fatalf("@audit [claude] leaked default agent model: got %q, want empty", auditModel)
	}
	if implModel != "gemini-4-neon-high" {
		t.Fatalf("@impl [agy] lost default agent model: got %q", implModel)
	}
	if implReadonly {
		t.Fatal("@impl [shared] was erroneously forced readonly by global --readonly")
	}
}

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
		if strings.Contains(opts.AppendSystemPrompt, "主观能动性") && strings.Contains(opts.Msg, "高能动性自治") {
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

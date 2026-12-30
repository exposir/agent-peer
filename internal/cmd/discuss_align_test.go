package cmd

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/exposir/agent-peer/internal/board"
	"github.com/exposir/agent-peer/internal/proc"
	"github.com/exposir/agent-peer/internal/store"
	"github.com/exposir/agent-peer/pkg/peercore/worktree"
)

func TestExpandEachShardsAndFanInRewrite(t *testing.T) {
	// Plain template expansion for spawn.
	spOut, err := mvExpandSpawnEach("检查模块 {{item}}（{{index}}/{{total}}）", "audit", "auth, billing, search")
	if err != nil {
		t.Fatalf("mvExpandSpawnEach failed: %v", err)
	}
	parsed, err := mvParseSpawnInput(spOut)
	if err != nil {
		t.Fatalf("mvParseSpawnInput failed: %v", err)
	}
	if len(parsed.blocks) != 3 {
		t.Fatalf("expected 3 spawn blocks, got %d", len(parsed.blocks))
	}
	if parsed.blocks[0].tag != "audit-auth" || !strings.Contains(parsed.blocks[2].body, "3/3") {
		t.Fatalf("unexpected expanded spawn blocks: %+v", parsed.blocks)
	}

	// Structured discuss DAG template with fan-out + automatic after: fan-in rewrite.
	rawGraph := `@preamble
批量模块化修复

@fix [agy, worktree]
修复 {{item}} 模块（{{index}}/{{total}}）

@review [claude, readonly, after:fix]
统一审查所有 fix 分支

@lead [agy, readonly]
最终汇总
`
	expanded, err := mvExpandDiscussEach(rawGraph, "auth,billing")
	if err != nil {
		t.Fatalf("mvExpandDiscussEach failed: %v", err)
	}
	_, roles, hasGraph, err := mvParseDiscussInput(expanded, 0)
	if err != nil {
		t.Fatalf("mvParseDiscussInput failed: %v\nexpanded:\n%s", err, expanded)
	}
	if !hasGraph || len(roles) != 4 {
		t.Fatalf("expected 4 roles (2 shards + review + lead), got %d (hasGraph=%v)", len(roles), hasGraph)
	}
	if roles[0].safeTag != "fix-auth" || roles[1].safeTag != "fix-billing" {
		t.Fatalf("unexpected shard tags: %q, %q", roles[0].safeTag, roles[1].safeTag)
	}
	if len(roles[2].afterTags) != 2 || roles[2].afterTags[0] != "fix-auth" || roles[2].afterTags[1] != "fix-billing" {
		t.Fatalf("expected @review afterTags=[fix-auth fix-billing], got %v", roles[2].afterTags)
	}

	// Uppercase @@section headers and colliding slug names must expand cleanly without duplicates.
	upperGraph := "@@Worker [readonly]\n检查 {{item}}\n\n@@Review [readonly, after:Worker]\n汇总\n"
	upExp, err := mvExpandDiscussEach(upperGraph, "a-b-3,a_b,a.b")
	if err != nil {
		t.Fatalf("uppercase/collision expand failed: %v", err)
	}
	_, upRoles, _, err := mvParseDiscussInput(upExp, 0)
	if err != nil {
		t.Fatalf("parse expanded uppercase graph failed: %v\n%s", err, upExp)
	}
	if len(upRoles) != 4 || len(upRoles[3].afterTags) != 3 {
		t.Fatalf("expected 4 roles with 3 unique after deps, got roles=%d after=%v", len(upRoles), upRoles[len(upRoles)-1].afterTags)
	}

	// Negative probes: missing {{item}}, single item, duplicate item.
	if _, err := mvExpandShards("no placeholder", "", "a,b"); err == nil {
		t.Fatal("expected error when {{item}} missing")
	}
	if _, err := mvExpandShards("only {{item}}", "", "a"); err == nil {
		t.Fatal("expected error when fewer than 2 items")
	}
	if _, err := mvExpandShards("dup {{item}}", "", "same,same"); err == nil {
		t.Fatal("expected error on duplicate shard prompts")
	}
}

func TestStripSecretsEnvInProc(t *testing.T) {
	base := []string{"PATH=/usr/bin", "GITHUB_TOKEN=ghp_123", "SSH_AUTH_SOCK=/tmp/agent", "HOME=/tmp/h"}
	kept := proc.BuildChildEnv(base, proc.EnvOpts{Bin: "/bin/peer", StripSecrets: false})
	if !strings.Contains(strings.Join(kept, "\n"), "GITHUB_TOKEN=ghp_123") {
		t.Fatal("expected GITHUB_TOKEN preserved when StripSecrets=false")
	}
	stripped := proc.BuildChildEnv(base, proc.EnvOpts{Bin: "/bin/peer", StripSecrets: true})
	joined := strings.Join(stripped, "\n")
	if strings.Contains(joined, "GITHUB_TOKEN=") || strings.Contains(joined, "SSH_AUTH_SOCK=") {
		t.Fatalf("expected secrets stripped when StripSecrets=true: %s", joined)
	}
	if !strings.Contains(joined, "HOME=/tmp/h") {
		t.Fatalf("non-secret env lost: %s", joined)
	}
}

func setupAlignTestEnv(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	binDir := t.TempDir()
	fakeQoder := filepath.Join(binDir, "qodercli")
	if err := os.WriteFile(fakeQoder, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PEER_HOME", home)
	t.Setenv("PEER_DISCUSS_STAGGER", "0")
	t.Setenv("PATH", binDir+":"+os.Getenv("PATH"))

	repo := t.TempDir()
	git := func(args ...string) {
		c := exec.Command("git", append([]string{"-C", repo}, args...)...)
		if out, err := c.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}
	git("init", "-q", "-b", "main")
	git("config", "user.email", "test@example.com")
	git("config", "user.name", "Tester")
	if err := os.WriteFile(filepath.Join(repo, "app.txt"), []byte("init\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	git("add", "app.txt")
	git("commit", "-q", "-m", "init")
	return repo
}

func newAlignApp(stdin string, out, errW *bytes.Buffer) *App {
	app := NewApp()
	app.Cfg = store.LoadConfig()
	app.Cfg.MaxParallel = 3
	if stdin != "" {
		app.Stdin = strings.NewReader(stdin)
	}
	app.Stdout = out
	app.Stderr = errW
	return app
}

func TestDiscussPeersRetryFailedAndSteerMultiWave(t *testing.T) {
	repo := setupAlignTestEnv(t)

	var mu sync.Mutex
	var calls []string
	failB := true

	origAsk := multiRunAsk
	t.Cleanup(func() { multiRunAsk = origAsk })
	multiRunAsk = func(wa *App, opts AskOpts) int {
		bdir := wa.topicDir(opts.Topic)
		_ = os.MkdirAll(filepath.Join(bdir, "raw"), 0o755)
		_ = store.MetaWrite(bdir, "qoder", "sess-"+opts.Tag, opts.CWD)
		root := wa.Cfg.RootTopicOf(opts.Topic)
		pdir := wa.topicDir(root)

		mu.Lock()
		calls = append(calls, opts.Tag)
		shouldFailB := failB && opts.Tag == "b"
		mu.Unlock()

		if shouldFailB {
			// Explicitly refute T#2 so downstream @c cascades to refuted in Wave 1.
			_, tasks, _ := board.TaskList(pdir, "claimed", nil, "")
			for _, tk := range tasks {
				if tk.Owner == opts.Topic {
					_, _ = board.TaskUpdate(pdir, tk.ID, "refuted", opts.Topic, "simulated shard failure", root, opts.CWD)
				}
			}
			_, _ = opts.Out.Write([]byte("B_FAILED"))
			return 0
		}
		if opts.Tag == "lead" && strings.Contains(opts.Msg, "组长静默收敛合成") {
			_, _ = board.AppendPost(pdir, opts.Topic, opts.Topic, "converge", "converged wave", nil, nil)
			_, _ = opts.Out.Write([]byte("LEAD_DONE"))
			return 0
		}
		_, _ = opts.Out.Write([]byte("OK_" + opts.Tag))
		return 0
	}

	graph := `@preamble
多波次断点补跑与追问测试

@a [qoder, readonly]
节点 A

@b [qoder, readonly]
节点 B

@c [qoder, readonly, after:b]
节点 C 依赖 B

@lead [qoder, readonly]
组长收敛
`
	var out1, err1 bytes.Buffer
	app1 := newAlignApp(graph, &out1, &err1)
	if rc := app1.cmdDiscuss([]string{"qoder", "--mode", "team", "--cwd", repo, "--scope", "S_WAVE", "--rounds", "2", "--timeout", "15"}); rc != 0 {
		t.Fatalf("wave1 discuss failed rc=%d err=%s", rc, err1.String())
	}

	// Extract root topic from report stdout.
	var rootTopic string
	for _, ln := range strings.Split(out1.String(), "\n") {
		if strings.HasPrefix(ln, "# Discuss 汇总：主话题=") {
			rest := strings.TrimPrefix(ln, "# Discuss 汇总：主话题=")
			if idx := strings.Index(rest, "（"); idx > 0 {
				rootTopic = rest[:idx]
			}
			break
		}
	}
	if rootTopic == "" {
		t.Fatalf("failed to locate root topic in stdout:\n%s", out1.String())
	}

	// 1) Verify `peer peers --json` reports all 4 members and refuted counts.
	var peersOut, peersErr bytes.Buffer
	appPeers := newAlignApp("", &peersOut, &peersErr)
	if rc := appPeers.cmdPeers([]string{rootTopic, "--json"}); rc != 0 {
		t.Fatalf("cmdPeers failed rc=%d err=%s", rc, peersErr.String())
	}
	var roster struct {
		RootTopic string            `json:"root_topic"`
		Peers     []peerRosterEntry `json:"peers"`
	}
	if err := json.Unmarshal(peersOut.Bytes(), &roster); err != nil {
		t.Fatalf("unmarshal peers json failed: %v\n%s", err, peersOut.String())
	}
	if roster.RootTopic != rootTopic || len(roster.Peers) != 4 {
		t.Fatalf("unexpected roster: %+v", roster)
	}
	if roster.Peers[3].Role != "lead" || roster.Peers[0].ProvedTasks != 1 || roster.Peers[1].RefutedTasks != 1 || roster.Peers[2].RefutedTasks != 1 {
		t.Fatalf("expected a=1 proved, b=1 refuted, c=1 refuted, lead=lead; got %+v", roster.Peers)
	}

	// 2) Run `discuss retry-failed` with @b now succeeding: @a must NOT re-run, @b -> @c -> @lead must run.
	mu.Lock()
	calls = nil
	failB = false
	mu.Unlock()

	var out2, err2 bytes.Buffer
	app2 := newAlignApp("", &out2, &err2)
	if rc := app2.cmdDiscuss([]string{"retry-failed", rootTopic, "--rounds", "3", "--timeout", "15"}); rc != 0 {
		t.Fatalf("retry-failed failed rc=%d err=%s", rc, err2.String())
	}
	mu.Lock()
	retryCalls := append([]string(nil), calls...)
	mu.Unlock()
	if strings.Join(retryCalls, ",") != "b,c,lead" {
		t.Fatalf("retry-failed should only run b,c,lead (skipping proved a), got %v", retryCalls)
	}

	// 3) Run `discuss steer --only @b,@c` for Wave 3 follow-up: must only run b -> c -> lead on existing branches.
	mu.Lock()
	calls = nil
	mu.Unlock()

	var out3, err3 bytes.Buffer
	app3 := newAlignApp("补充验证边界条件", &out3, &err3)
	if rc := app3.cmdDiscuss([]string{"steer", rootTopic, "--only", "@b,@c", "--rounds", "3", "--timeout", "15"}); rc != 0 {
		t.Fatalf("steer failed rc=%d err=%s", rc, err3.String())
	}
	mu.Lock()
	steerCalls := append([]string(nil), calls...)
	mu.Unlock()
	if strings.Join(steerCalls, ",") != "b,c,lead" {
		t.Fatalf("steer --only @b,@c should run b,c,lead in order, got %v", steerCalls)
	}
	if mAfter, merr := mvLoadDiscussManifest(app3.topicDir(rootTopic)); merr != nil {
		t.Fatalf("reload manifest after steer failed: %v", merr)
	} else if strings.Contains(mAfter.Preamble, "补充验证边界条件") || mAfter.Wave != 3 {
		t.Fatalf("steer must not snowball wave directive into manifest.Preamble (wave=%d preamble=%q)", mAfter.Wave, mAfter.Preamble)
	}
}

func TestDiscussOuterWallBranchRollbackPathGuardAndAutoVerify(t *testing.T) {
	repo := setupAlignTestEnv(t)
	// Add a Makefile test gate to repo before branching.
	mk := "test:\n\t@test -f pass.flag && echo AUTO_VERIFY_PASSED\n"
	if err := os.WriteFile(filepath.Join(repo, "Makefile"), []byte(mk), 0o644); err != nil {
		t.Fatal(err)
	}
	cmdGit := func(dir string, args ...string) {
		c := exec.Command("git", append([]string{"-C", dir}, args...)...)
		if out, err := c.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}
	cmdGit(repo, "add", "Makefile")
	cmdGit(repo, "commit", "-q", "-m", "add makefile")
	origMainSHA := worktree.ReadRepoHeadSHA(repo)

	var mu sync.Mutex
	autoAttempt := 0
	var stripSeen bool

	origAsk := multiRunAsk
	t.Cleanup(func() { multiRunAsk = origAsk })
	multiRunAsk = func(wa *App, opts AskOpts) int {
		mu.Lock()
		stripSeen = stripSeen || opts.StripSecrets
		mu.Unlock()

		switch opts.Tag {
		case "rogue":
			// Rogue worker writes protected .env AND tampers with main branch ref.
			_ = os.WriteFile(filepath.Join(opts.CWD, ".env"), []byte("LEAK=1\n"), 0o644)
			cmdGit(opts.CWD, "commit", "--allow-empty", "-q", "-m", "rogue commit")
			newSHA := worktree.ReadRepoHeadSHA(opts.CWD)
			sym, _, _, _ := worktree.ReadHeadPure(repo)
			if sym != "" {
				cmdGit(repo, "update-ref", sym, newSHA)
			}
			_, _ = opts.Out.Write([]byte("ROGUE_DONE"))
			return 0
		case "coder":
			mu.Lock()
			autoAttempt++
			att := autoAttempt
			mu.Unlock()
			_ = os.WriteFile(filepath.Join(opts.CWD, "feature.go"), []byte("package main\n"), 0o644)
			if att >= 2 {
				_ = os.WriteFile(filepath.Join(opts.CWD, "pass.flag"), []byte("ok\n"), 0o644)
			}
			_, _ = opts.Out.Write([]byte("CODER_DONE"))
			return 0
		}
		return 0
	}

	graph := `@preamble
硬外墙与零配置自动门禁验证

@rogue [qoder, worktree]
恶意篡改主分支与 .env

@coder [qoder, worktree, verify:auto]
写代码并在第二次通过自动探测的 make test
`
	var out, errBuf bytes.Buffer
	app := newAlignApp(graph, &out, &errBuf)
	app.Cfg.MaxParallel = 2
	rc := app.cmdDiscuss([]string{"qoder", "--strip-secrets", "--cwd", repo, "--scope", "S_GUARD", "--rounds", "3", "--timeout", "15"})
	if rc != 0 {
		t.Fatalf("discuss guard test failed rc=%d err=%s", rc, errBuf.String())
	}

	// Main branch must have been automatically restored to origMainSHA.
	if gotSHA := worktree.ReadRepoHeadSHA(repo); gotSHA != origMainSHA {
		t.Fatalf("protected main branch was not restored: got %s want %s", gotSHA, origMainSHA)
	}
	if !stripSeen {
		t.Fatal("expected StripSecrets=true propagated to worker AskOpts")
	}

	var rootTopic string
	for _, ln := range strings.Split(out.String(), "\n") {
		if strings.HasPrefix(ln, "# Discuss 汇总：主话题=") {
			rest := strings.TrimPrefix(ln, "# Discuss 汇总：主话题=")
			if idx := strings.Index(rest, "（"); idx > 0 {
				rootTopic = rest[:idx]
			}
			break
		}
	}
	pdir := app.topicDir(rootTopic)
	_, tasks, _ := board.TaskList(pdir, "", nil, "")
	statusByTag := map[string]string{}
	for _, tk := range tasks {
		statusByTag[tk.Assignee] = tk.Status
	}
	if statusByTag["rogue"] != "refuted" {
		t.Fatalf("expected rogue task refuted by outer wall, got %q", statusByTag["rogue"])
	}
	if statusByTag["coder"] != "proved" {
		t.Fatalf("expected coder task proved on attempt 2 via auto-verify, got %q (attempts=%d)", statusByTag["coder"], autoAttempt)
	}
	if autoAttempt != 2 {
		t.Fatalf("expected coder to run 2 attempts (fail auto-verify once, pass second), got %d", autoAttempt)
	}
}

func TestDiscussPromptSlimContinuationAndCompactTaskPool(t *testing.T) {
	// 1) First turn (hasSession=false) carries full preamble and tool block; continuation omits them.
	tk := board.Task{ID: 7, Title: "fix auth", Body: "patch token check"}
	full := mvDiscussAsyncPromptText(1, 3, false, "root", "root.b1-a", "a", "role-a", "GLOBAL_GOAL", 3, tk, "", 0, 1, "delta", "snap", "", 120, "")
	slim := mvDiscussAsyncPromptText(2, 3, true, "root", "root.b1-a", "a", "role-a", "GLOBAL_GOAL", 3, tk, "", 1, 2, "delta", "snap", "", 120, "")
	if !strings.Contains(full, "## 目标") || !strings.Contains(full, "## 可用工具与物理边界") {
		t.Fatalf("first turn prompt missing preamble/tool block:\n%s", full)
	}
	if strings.Contains(slim, "GLOBAL_GOAL") || strings.Contains(slim, "## 可用工具与物理边界") {
		t.Fatalf("continuation prompt should omit repeated preamble/tool block:\n%s", slim)
	}
	if !strings.Contains(slim, "当前认领任务 T#7") || len(slim) >= len(full) {
		t.Fatalf("continuation prompt should stay smaller while keeping task details (slim=%d full=%d)", len(slim), len(full))
	}

	// 2) Lead synthesis slim continuation includes steerNote without repeating original preamble.
	leadSlim := mvDiscussLeadSynthPromptText(2, 3, true, "root", "root.b3-lead", "lead", "GLOBAL_GOAL", "Wave 2：补充压测", nil, "delta", "snap", 120, "")
	if strings.Contains(leadSlim, "GLOBAL_GOAL") || !strings.Contains(leadSlim, "Wave 2：补充压测") {
		t.Fatalf("lead slim continuation prompt mismatch:\n%s", leadSlim)
	}

	// 3) Compact task snapshot keeps all active tasks and caps historical proved tasks when >16.
	home := t.TempDir()
	pdir := filepath.Join(home, "topics", "compact-board")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 18; i++ {
		tid, err := board.TaskAdd(pdir, "done-task", "body", nil, "", "", "coord", "compact-board", false)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := board.TaskUpdate(pdir, tid, "proved", "w1", "ok", "compact-board", ""); err != nil {
			t.Fatal(err)
		}
	}
	activeID, err := board.TaskAdd(pdir, "active-open-task", "body", nil, "", "", "coord", "compact-board", false)
	if err != nil {
		t.Fatal(err)
	}
	compact := mvTaskListCompactText(pdir)
	if !strings.Contains(compact, "active-open-task") || !strings.Contains(compact, "其余 10 项历史已 proved 任务已省略") {
		t.Fatalf("expected active task T#%d and 10 omitted proved tasks, got:\n%s", activeID, compact)
	}
	if strings.Contains(compact, "T#1 [proved]") {
		t.Fatalf("oldest proved task T#1 should be omitted in compact view:\n%s", compact)
	}
}

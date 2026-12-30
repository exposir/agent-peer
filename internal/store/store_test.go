package store

import (
	"bytes"
	"context"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestConfigNormalizeAndModelPrecedence(t *testing.T) {
	peerHome := t.TempDir()
	t.Setenv("PEER_HOME", peerHome)
	t.Setenv("PEER_TIMEOUT", "900")
	t.Setenv("PEER_MAX_PARALLEL", "12")
	t.Setenv("PEER_WAIT_POLL", "1.5")

	cfgContent := strings.Join([]string{
		"# comment line",
		"claude_model = \"claude-sonnet-4-5\"",
		"codex_model = 'gpt-5.3-codex'",
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(peerHome, "config"), []byte(cfgContent), 0o644); err != nil {
		t.Fatal(err)
	}

	cfg := LoadConfig()
	if cfg.PeerHome != peerHome || cfg.TimeoutSec != 900 || cfg.MaxParallel != 12 || cfg.WaitPollSec != 1.5 {
		t.Fatalf("unexpected loaded config: %+v", cfg)
	}

	// Config file fallback
	t.Setenv("PEER_CLAUDE_MODEL", "")
	if got := cfg.ModelForAgent("claude"); got != "claude-sonnet-4-5" {
		t.Fatalf("expected config model, got %q", got)
	}
	// Env var overrides config file
	t.Setenv("PEER_CLAUDE_MODEL", "claude-opus-4-7")
	if got := cfg.ModelForAgent("claude"); got != "claude-opus-4-7" {
		t.Fatalf("expected env model override, got %q", got)
	}
	// RoundModel overrides both env and config
	cfg.RoundModel = "round-explicit-model"
	if got := cfg.ModelForAgent("claude"); got != "round-explicit-model" {
		t.Fatalf("expected round model override, got %q", got)
	}

	aliases := map[string]string{
		"claude-code": "claude",
		"codex-cli":   "codex",
		"qodercli":    "qoder",
		"dsh-tui":     "dst",
		"oc":          "opencode",
		"pi":          "pi",
		"agy":         "agy",
		"antigravity": "agy",
		"agy-cli":     "agy",
	}
	for raw, want := range aliases {
		got, err := NormalizeAgent(raw)
		if err != nil || got != want {
			t.Fatalf("NormalizeAgent(%q) = (%q, %v), want %q", raw, got, err, want)
		}
	}
	if _, err := NormalizeAgent("unknown-agent"); err == nil {
		t.Fatal("expected error for unsupported agent")
	}
	if AgentCLI("qoder") != "qodercli" || AgentCLI("dst") != "dsh" || AgentCLI("claude") != "claude" {
		t.Fatal("unexpected AgentCLI mapping")
	}
}

func TestValidationHelpers(t *testing.T) {
	for _, bad := range []string{"", ".", "..", "a/b", "../escape", "bad space"} {
		if err := CheckTopic(bad); err == nil {
			t.Fatalf("CheckTopic(%q) should fail", bad)
		}
	}
	if err := CheckTopic("claude-20261224.b1_ok"); err != nil {
		t.Fatalf("CheckTopic valid failed: %v", err)
	}
	if err := CheckScope(""); err != nil {
		t.Fatalf("CheckScope empty should succeed: %v", err)
	}
	if err := CheckScope(".."); err == nil {
		t.Fatal("CheckScope(..) should fail")
	}
	if err := CheckTag("b1_tag-2"); err != nil {
		t.Fatalf("CheckTag valid failed: %v", err)
	}
	if err := CheckTag("bad.dot"); err == nil {
		t.Fatal("CheckTag with dot should fail")
	}
	if err := CheckUses("phone,deploy_1"); err != nil {
		t.Fatalf("CheckUses valid failed: %v", err)
	}
	if err := CheckUses("phone,,deploy"); err == nil {
		t.Fatal("CheckUses empty segment should fail")
	}
	if err := CheckCWD(t.TempDir()); err != nil {
		t.Fatalf("CheckCWD temp dir failed: %v", err)
	}
	if err := CheckCWD(filepath.Join(t.TempDir(), "missing")); err == nil {
		t.Fatal("CheckCWD missing dir should fail")
	}
}

func TestTopicHierarchyTranscriptStateAndUsage(t *testing.T) {
	peerHome := t.TempDir()
	cfg := &Config{PeerHome: peerHome}

	rootDir := cfg.TopicDir("root-a")
	b1Dir := cfg.TopicDir("root-a.b1")
	b2Dir := cfg.TopicDir("root-a.b1.c1")
	for _, d := range []string{rootDir, b1Dir, b2Dir} {
		if err := os.MkdirAll(filepath.Join(d, "raw"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	_ = os.WriteFile(filepath.Join(b1Dir, "parent"), []byte("root-a\n"), 0o644)
	_ = os.WriteFile(filepath.Join(b2Dir, "parent"), []byte("root-a.b1\n"), 0o644)

	if got := cfg.RootTopicOf("root-a.b1.c1"); got != "root-a" {
		t.Fatalf("RootTopicOf = %q, want root-a", got)
	}
	if got := cfg.TopicDepth("root-a.b1.c1"); got != 2 {
		t.Fatalf("TopicDepth = %d, want 2", got)
	}

	// Cycle guard on malformed parent pointers
	cycA := cfg.TopicDir("cyc-a")
	cycB := cfg.TopicDir("cyc-b")
	_ = os.MkdirAll(cycA, 0o755)
	_ = os.MkdirAll(cycB, 0o755)
	_ = os.WriteFile(filepath.Join(cycA, "parent"), []byte("cyc-b\n"), 0o644)
	_ = os.WriteFile(filepath.Join(cycB, "parent"), []byte("cyc-a\n"), 0o644)
	if got := cfg.TopicDepth("cyc-a"); got != 2 {
		t.Fatalf("cycle TopicDepth should terminate deterministically, got %d", got)
	}

	// Meta, transcript, raw turns, usage, and state.json rollup
	if err := MetaWrite(b1Dir, "claude", "sess-123", peerHome); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(b1Dir, "raw", "001-claude.log"), []byte("ok\n"), 0o644)
	_ = os.WriteFile(filepath.Join(b1Dir, "raw", "001-claude.log.err"), []byte("ignore\n"), 0o644)
	if got := Turns(b1Dir); got != 1 {
		t.Fatalf("Turns = %d, want 1", got)
	}

	if err := AppendTranscript(b1Dir, "user", "请排查锁竞争"); err != nil {
		t.Fatal(err)
	}
	if err := AppendTranscript(b1Dir, "claude", "第一行结论\n\n第二段详情"); err != nil {
		t.Fatal(err)
	}
	if ans := LastAnswer(b1Dir, "claude"); ans != "第一行结论\n\n第二段详情" {
		t.Fatalf("LastAnswer = %q", ans)
	}

	// Zero-metric UsageRecord is ignored; real metrics accumulate
	if sum, err := AppendUsage(b1Dir, UsageRecord{Turn: 0, Agent: "claude"}); err != nil || sum != nil {
		t.Fatalf("expected nil summary for zero metrics, got %+v err=%v", sum, err)
	}
	_, err := AppendUsage(b1Dir, UsageRecord{
		Turn:            1,
		Agent:           "claude",
		Model:           "sonnet",
		InputTokens:     1200,
		OutputTokens:    300,
		CacheReadTokens: 5000,
		CostUSD:         0.0125,
		DurationMS:      1800,
	})
	if err != nil {
		t.Fatal(err)
	}
	sum, err := AppendUsage(b1Dir, UsageRecord{
		Turn:         2,
		Agent:        "claude",
		InputTokens:  800,
		OutputTokens: 200,
		CostUSD:      0.0075,
		DurationMS:   900,
	})
	if err != nil || sum == nil {
		t.Fatalf("AppendUsage turn 2 failed: sum=%+v err=%v", sum, err)
	}
	if sum.Turns != 2 || sum.InputTokens != 2000 || sum.OutputTokens != 500 || sum.CacheReadTokens != 5000 {
		t.Fatalf("unexpected usage summary: %+v", sum)
	}
	if compact := FormatUsageCompact(sum); !strings.Contains(compact, "in=2000 out=500 cache=5000 cost=$0.0200") {
		t.Fatalf("unexpected FormatUsageCompact: %q", compact)
	}

	// Worktree active vs cleaned state reflection in StateWrite
	_ = os.WriteFile(filepath.Join(b1Dir, "worktree"), []byte("path=/tmp/wt1\nbranch=peer/b1\nbase_sha=abc123\nrepo=/repo\n"), 0o644)
	if err := StateWrite(b1Dir, "done", 0, "排查锁竞争", "已修复锁竞争并补齐回归测试"); err != nil {
		t.Fatal(err)
	}
	st := StateRead(b1Dir)
	if st == nil || st.Agent != "claude" || st.Parent != "root-a" || st.Worktree != "/tmp/wt1" || st.Usage == nil || st.Usage.Turns != 2 {
		t.Fatalf("unexpected StateRead: %+v", st)
	}

	_ = os.WriteFile(filepath.Join(b1Dir, "worktree"), []byte("path=/tmp/wt1\nbranch=peer/b1\ncleaned=1\nrepo=/repo\n"), 0o644)
	if err := StateWrite(b1Dir, "merged", 0, "", ""); err != nil {
		t.Fatal(err)
	}
	st2 := StateRead(b1Dir)
	if st2 == nil || st2.Worktree != "" || st2.Goal != "排查锁竞争" || st2.Summary != "已修复锁竞争并补齐回归测试" {
		t.Fatalf("cleaned worktree should clear Worktree while preserving Goal/Summary: %+v", st2)
	}

	// Unicode rune truncation safety
	if got := CompactOneLine("  你好\n世界\t测试  ", 4); got != "你好 世" {
		t.Fatalf("CompactOneLine UTF-8 rune cut failed: %q", got)
	}
	if got := TailUTF8("甲乙丙丁戊", 3); got != "丙丁戊" {
		t.Fatalf("TailUTF8 UTF-8 rune cut failed: %q", got)
	}
}

func TestTryMutexAndWriteLockOwnerPersistCompleteOwnerAndPID(t *testing.T) {
	base := t.TempDir()
	freshLock := filepath.Join(base, "fresh", "lock")
	var stderr bytes.Buffer
	if !TryMutex(freshLock, &stderr) {
		t.Fatal("TryMutex failed on fresh lock")
	}

	takeoverLock := filepath.Join(base, "takeover", "lock")
	if err := os.MkdirAll(takeoverLock, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(takeoverLock, "pid"), []byte("99999999\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	prevReaper := StaleReaper
	StaleReaper = func(string, io.Writer) {}
	defer func() { StaleReaper = prevReaper }()
	if !TryMutex(takeoverLock, &stderr) {
		t.Fatal("TryMutex failed to take over dead-PID lock")
	}

	directLock := filepath.Join(base, "direct", "lock")
	if err := os.MkdirAll(directLock, 0o755); err != nil {
		t.Fatal(err)
	}
	writeLockOwner(directLock)

	myPID := os.Getpid()
	wantStart, alive, startErr := PIDStartTime(myPID)
	if startErr != nil || !alive || wantStart == "" {
		t.Fatalf("PIDStartTime(%d) = (%q, %v, %v); test process must expose start fingerprint", myPID, wantStart, alive, startErr)
	}

	for _, lockDir := range []string{freshLock, takeoverLock, directLock} {
		pidRaw, err := os.ReadFile(filepath.Join(lockDir, "pid"))
		if err != nil {
			t.Fatalf("%s: missing pid file: %v", lockDir, err)
		}
		if got := strings.TrimSpace(string(pidRaw)); got != strconv.Itoa(myPID) {
			t.Fatalf("%s: pid = %q, want %d", lockDir, got, myPID)
		}

		ownerRaw, err := os.ReadFile(filepath.Join(lockDir, "owner"))
		if err != nil {
			t.Fatalf("%s: missing owner file: %v", lockDir, err)
		}
		ownerText := string(ownerRaw)
		for _, prefix := range []string{"pid=", "start=", "created="} {
			if !strings.Contains(ownerText, "\n"+prefix) && !strings.HasPrefix(ownerText, prefix) {
				t.Fatalf("%s: owner missing %q line: %q", lockDir, prefix, ownerText)
			}
		}
		kv := ParseKV(filepath.Join(lockDir, "owner"))
		if kv["pid"] != strconv.Itoa(myPID) {
			t.Fatalf("%s: parsed owner pid = %q, want %d", lockDir, kv["pid"], myPID)
		}
		if kv["start"] != wantStart {
			t.Fatalf("%s: parsed owner start = %q, want %q", lockDir, kv["start"], wantStart)
		}
		created, err := strconv.ParseInt(kv["created"], 10, 64)
		if err != nil || created < time.Now().Add(-2*time.Minute).Unix() || created > time.Now().Add(time.Minute).Unix() {
			t.Fatalf("%s: created = %q is not a recent unix timestamp (err=%v)", lockDir, kv["created"], err)
		}
		if pid, ownerAlive := LockOwnerAlive(lockDir); !ownerAlive || pid != myPID {
			t.Fatalf("%s: LockOwnerAlive = (%d, %v), want (%d, true)", lockDir, pid, ownerAlive, myPID)
		}

		entries, err := os.ReadDir(lockDir)
		if err != nil {
			t.Fatal(err)
		}
		for _, entry := range entries {
			if strings.Contains(entry.Name(), ".tmp.") {
				t.Fatalf("%s: atomic write left temp residue %q", lockDir, entry.Name())
			}
		}
	}
}

func TestLockTakeoverPIDReuseGraceAndAdmit(t *testing.T) {
	peerHome := t.TempDir()
	cfg := &Config{
		PeerHome:    peerHome,
		MaxParallel: 1,
		WaitSec:     1,
		WaitStepSec: 1,
	}

	// 1. Stale dead-PID lock is reaped & taken over atomically
	reaped := 0
	prevReaper := StaleReaper
	StaleReaper = func(lockDir string, stderr io.Writer) {
		reaped++
	}
	defer func() { StaleReaper = prevReaper }()

	t1Dir := cfg.TopicDir("t-stale")
	lock1 := filepath.Join(t1Dir, "lock")
	if err := os.MkdirAll(lock1, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(lock1, "pid"), []byte("99999999\n"), 0o644)

	var stderr bytes.Buffer
	if !TryMutex(lock1, &stderr) {
		t.Fatal("expected TryMutex to take over dead-PID lock")
	}
	if reaped != 1 {
		t.Fatalf("expected StaleReaper invoked once, got %d", reaped)
	}
	if pid, alive := LockAlive(t1Dir); !alive || pid != os.Getpid() {
		t.Fatalf("expected current pid to own lock1, got pid=%d alive=%v", pid, alive)
	}

	// 2. PID reuse detection: live PID (current process) with mismatched start= fingerprint counts as dead!
	fakeReuseLock := filepath.Join(cfg.TopicDir("t-pid-reuse"), "lock")
	_ = os.MkdirAll(fakeReuseLock, 0o755)
	_ = os.WriteFile(filepath.Join(fakeReuseLock, "pid"), []byte("1\n"), 0o644)
	_ = os.WriteFile(filepath.Join(fakeReuseLock, "owner"), []byte("pid=1\nstart=Thu Jan  1 00:00:01 1970\n"), 0o644)
	if _, alive := LockOwnerAlive(fakeReuseLock); alive {
		// Note: only fails if PID 1 ps lstart succeeds and differs; on macOS ps -p 1 returns launchd start time != 1970
		if _, p1Alive, p1Err := PIDStartTime(1); p1Err == nil && p1Alive {
			t.Fatal("expected mismatched owner start= fingerprint to be treated as stale PID reuse")
		}
	}

	// 3. Fresh pid-less lock (<60s) is protected by grace window; aged pid-less lock (>60s) is taken over
	graceLock := filepath.Join(cfg.TopicDir("t-grace"), "lock")
	_ = os.MkdirAll(graceLock, 0o755)
	if _, alive := LockOwnerAlive(graceLock); !alive {
		t.Fatal("fresh pid-less lock under 60s should be protected by grace window")
	}
	oldTime := time.Now().Add(-120 * time.Second)
	_ = os.Chtimes(graceLock, oldTime, oldTime)
	if _, alive := LockOwnerAlive(graceLock); alive {
		t.Fatal("aged pid-less lock >=60s should be detected as stale")
	}
	if !TryMutex(graceLock, &stderr) {
		t.Fatal("expected TryMutex to take over aged pid-less lock")
	}

	// 4. Context cancellation aborts WaitFastMutexCtx promptly
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := WaitFastMutexCtx(ctx, graceLock, "cancelled-lock", 5, &stderr); err == nil {
		t.Fatal("expected cancelled context error from WaitFastMutexCtx")
	}

	// 5. Admit + LockManager ReleaseAll cleans lock and scope active topic resolution
	lm := NewLockManager()
	rc := cfg.Admit(lm, "t-admit-1", "scope-x", false, &stderr)
	if rc != 0 {
		t.Fatalf("Admit failed with rc=%d stderr=%s", rc, stderr.String())
	}
	if cnt := cfg.CountRunning("scope-x"); cnt != 1 {
		t.Fatalf("CountRunning = %d, want 1", cnt)
	}
	lm.ReleaseAll()
	if _, alive := LockAlive(cfg.TopicDir("t-admit-1")); alive {
		t.Fatal("expected lock released after ReleaseAll")
	}

	// ScopeActiveMainTopic & AppendUniqueLine
	topicsList := cfg.CurrentFile("scope-x", ".topics")
	_ = AppendUniqueLine(topicsList, "t-admit-1")
	_ = AppendUniqueLine(topicsList, "t-admit-1")
	if lines := ReadLines(topicsList); len(lines) != 1 {
		t.Fatalf("AppendUniqueLine duplicated entry: %v", lines)
	}
	_ = AtomicWriteFile(cfg.CurrentFile("scope-x", "codex"), []byte("codex-topic-1\n"), 0o644)
	_ = AtomicWriteFile(cfg.CurrentFile("scope-x", ".last"), []byte("codex\n"), 0o644)
	if got := cfg.ScopeActiveMainTopic("scope-x"); got != "codex-topic-1" {
		t.Fatalf("ScopeActiveMainTopic = %q, want codex-topic-1", got)
	}
}

func TestAtomicWriteFileCleansTempOnFailure(t *testing.T) {
	// Rename failure: target path is an existing directory.
	dir := t.TempDir()
	targetDir := filepath.Join(dir, "target")
	if err := os.Mkdir(targetDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := AtomicWriteFile(targetDir, []byte("x"), 0o644); err == nil {
		t.Fatal("expected rename over directory to fail")
	}
	if ents, err := os.ReadDir(dir); err != nil {
		t.Fatal(err)
	} else {
		for _, e := range ents {
			if strings.Contains(e.Name(), ".tmp.") {
				t.Fatalf("temp file leaked after rename failure: %s", e.Name())
			}
		}
	}

	// Write failure: directory is read-only.
	if os.Geteuid() != 0 {
		roDir := filepath.Join(t.TempDir(), "ro")
		if err := os.Mkdir(roDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(roDir, 0o555); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(roDir, 0o755) })
		if err := AtomicWriteFile(filepath.Join(roDir, "out"), []byte("x"), 0o644); err == nil {
			t.Fatal("expected write in read-only dir to fail")
		}
		if ents, err := os.ReadDir(roDir); err != nil {
			t.Fatal(err)
		} else if len(ents) != 0 {
			t.Fatalf("temp file leaked after write failure: %v", ents)
		}
	}

	// Success path still replaces the target atomically.
	okDir := t.TempDir()
	out := filepath.Join(okDir, "out.txt")
	if err := AtomicWriteFile(out, []byte("v1"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := AtomicWriteFile(out, []byte("v2"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(out); err != nil || string(got) != "v2" {
		t.Fatalf("AtomicWriteFile content=%q err=%v", got, err)
	}
}

func TestAgentPriorityRespectsDefaultAgentConfigAndEnv(t *testing.T) {
	home := t.TempDir()
	t.Setenv("PEER_HOME", home)
	t.Setenv("PEER_DEFAULT_AGENT", "")
	cfg := LoadConfig()

	if got := cfg.AgentPriority(); len(got) != len(AgentOrder) || got[0] != "claude" {
		t.Fatalf("default AgentPriority() = %v, want claude first", got)
	}

	if err := os.WriteFile(filepath.Join(home, "config"), []byte("default_agent=antigravity\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gotCfg := cfg.AgentPriority()
	if gotCfg[0] != "agy" || len(gotCfg) != len(AgentOrder) {
		t.Fatalf("config default_agent AgentPriority() = %v, want agy first without duplicates", gotCfg)
	}

	t.Setenv("PEER_DEFAULT_AGENT", "codex")
	gotEnv := cfg.AgentPriority()
	if gotEnv[0] != "codex" || len(gotEnv) != len(AgentOrder) {
		t.Fatalf("env PEER_DEFAULT_AGENT AgentPriority() = %v, want codex first", gotEnv)
	}
}

func TestUsageCumulativeCostNoDoubleCount(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "topics", "cl-cum")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	turns := []UsageRecord{
		{Turn: 1, Agent: "claude", InputTokens: 1000, OutputTokens: 100, CostUSD: 16.50, CostCumulative: true, DurationMS: 1000},
		{Turn: 2, Agent: "claude", InputTokens: 500, OutputTokens: 50, CostUSD: 22.00, CostCumulative: true, DurationMS: 500},
		{Turn: 3, Agent: "claude", InputTokens: 800, OutputTokens: 80, CostUSD: 43.50, CostCumulative: true, DurationMS: 800},
		// Simulated underlying session reset (counter drops below previous cumulative value)
		{Turn: 4, Agent: "claude", InputTokens: 200, OutputTokens: 20, CostUSD: 1.50, CostCumulative: true, DurationMS: 200},
		{Turn: 5, Agent: "claude", InputTokens: 300, OutputTokens: 30, CostUSD: 4.00, CostCumulative: true, DurationMS: 300},
	}
	var sum *UsageSummary
	var err error
	for _, rec := range turns {
		sum, err = AppendUsage(dir, rec)
		if err != nil {
			t.Fatalf("AppendUsage turn %d: %v", rec.Turn, err)
		}
	}
	if sum == nil || sum.Turns != 5 || sum.InputTokens != 2800 || sum.OutputTokens != 280 {
		t.Fatalf("unexpected token rollup: %+v", sum)
	}
	// 43.50 (session 1) + 4.00 (session 2) = 47.50, NOT 16.50+22.00+43.50+1.50+4.00 = 87.50.
	if diff := sum.CostUSD - 47.50; diff < -1e-6 || diff > 1e-6 {
		t.Fatalf("cumulative cost double-counted: got %.4f, want 47.5000", sum.CostUSD)
	}
}

func TestStateWritePersistsReadonlyAndMode(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "topics", "ro-topic")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := MetaWrite(dir, "agy", "s1", t.TempDir()); err != nil {
		t.Fatal(err)
	}
	if err := AtomicWriteFile(filepath.Join(dir, "readonly"), []byte("1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := StateWrite(dir, "waiting", 0, "audit", "ok"); err != nil {
		t.Fatal(err)
	}
	st := StateRead(dir)
	if st == nil || !st.Readonly || st.Mode != "readonly" {
		t.Fatalf("expected readonly=true mode=readonly in state.json, got %+v", st)
	}

	_ = os.Remove(filepath.Join(dir, "readonly"))
	if err := AtomicWriteFile(filepath.Join(dir, "fork_meta"), []byte("mode=shared\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := StateWrite(dir, "waiting", 0, "", ""); err != nil {
		t.Fatal(err)
	}
	st2 := StateRead(dir)
	if st2 == nil || st2.Readonly || st2.Mode != "shared" {
		t.Fatalf("expected readonly=false mode=shared, got %+v", st2)
	}
}

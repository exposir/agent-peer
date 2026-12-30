package cmd

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/exposir/agent-peer/internal/gitwt"
	"github.com/exposir/agent-peer/internal/store"
)

func btSetupHome(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("PEER_HOME", home)
	t.Setenv("PEER_SCOPE", "S")
	t.Setenv("PEER_FROM", "tester")
	t.Setenv("PEER_TIMEOUT", "30")
	t.Setenv("PEER_WAIT", "3")
	t.Setenv("PEER_WAIT_STEP", "1")
	t.Setenv("PEER_ROOT_TOPIC", "")
	t.Setenv("PEER_TOPIC", "")
	t.Setenv("PEER_READONLY", "")
	t.Setenv("PEER_OFFLINE", "")
	return home
}

func btNewApp(t *testing.T, stdin string) (*App, *bytes.Buffer, *bytes.Buffer) {
	t.Helper()
	cfg := store.LoadConfig()
	var out, errb bytes.Buffer
	a := &App{Cfg: cfg, Stdin: strings.NewReader(stdin), Stdout: &out, Stderr: &errb, LM: store.NewLockManager()}
	t.Cleanup(func() { a.LM.ReleaseAll() })
	return a, &out, &errb
}

func btWrite(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func btGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v in %s failed: %v\n%s", args, dir, err, out)
	}
	return strings.TrimSpace(string(out))
}

func btSetupRepo(t *testing.T) string {
	t.Helper()
	t.Setenv("GIT_AUTHOR_NAME", "peer-test")
	t.Setenv("GIT_AUTHOR_EMAIL", "peer-test@example.com")
	t.Setenv("GIT_COMMITTER_NAME", "peer-test")
	t.Setenv("GIT_COMMITTER_EMAIL", "peer-test@example.com")
	root := t.TempDir()
	btGit(t, root, "init", "-b", "main")
	btWrite(t, filepath.Join(root, "README.md"), "base\n")
	btGit(t, root, "add", ".")
	btGit(t, root, "commit", "-m", "init")
	return root
}

func btMkTopic(t *testing.T, home, topic, agent, session, cwd string) string {
	t.Helper()
	d := filepath.Join(home, "topics", topic)
	if err := os.MkdirAll(filepath.Join(d, "raw"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := store.MetaWrite(d, agent, session, cwd); err != nil {
		t.Fatal(err)
	}
	return d
}

func btSetCurrent(t *testing.T, home, scope, agent, topic string) {
	t.Helper()
	cd := filepath.Join(home, "current", scope)
	btWrite(t, filepath.Join(cd, agent), topic+"\n")
	btWrite(t, filepath.Join(cd, ".last"), agent+"\n")
	btWrite(t, filepath.Join(cd, ".topics"), topic+"\n")
}

func btFakeClaude(t *testing.T) {
	t.Helper()
	bin := t.TempDir()
	script := `#!/bin/sh
sid="sid-fake"
prev=""
for a in "$@"; do
  if [ "$prev" = "--resume" ]; then sid="$a"; fi
  prev="$a"
done
printf '{"type":"result","subtype":"success","session_id":"%s","result":"fake ok"}\n' "$sid"
`
	if err := os.WriteFile(filepath.Join(bin, "claude"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
}

func btStubbed(errb *bytes.Buffer) bool {
	return strings.Contains(errb.String(), "not implemented")
}

func btBoardRecords(t *testing.T, dir string) []map[string]any {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, "board.jsonl"))
	if err != nil {
		return nil
	}
	var out []map[string]any
	for _, ln := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		if ln == "" {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(ln), &m); err != nil {
			t.Fatalf("bad board.jsonl line %q: %v", ln, err)
		}
		out = append(out, m)
	}
	return out
}

func btWriteLock(t *testing.T, topicDir string, pid int) {
	t.Helper()
	btWrite(t, filepath.Join(topicDir, "lock", "pid"), strconv.Itoa(pid)+"\n")
}

func btReal(t *testing.T, p string) string {
	t.Helper()
	if real, err := filepath.EvalSymlinks(p); err == nil {
		if abs, err2 := filepath.Abs(real); err2 == nil {
			return abs
		}
		return real
	}
	return p
}

// ---------- fork tests ----------

func TestForkValidationErrors(t *testing.T) {
	home := btSetupHome(t)
	tmp := t.TempDir()
	root := btMkTopic(t, home, "main1", "claude", "s1", tmp)
	_ = root
	btSetCurrent(t, home, "S", "claude", "main1")
	branchDir := btMkTopic(t, home, "main1.b1-old", "claude", "sb", tmp)
	btWrite(t, filepath.Join(branchDir, "parent"), "main1\n")
	d2Dir := btMkTopic(t, home, "main1.b1-old.b1-d2", "claude", "sd2", tmp)
	btWrite(t, filepath.Join(d2Dir, "parent"), "main1.b1-old\n")
	d3Dir := btMkTopic(t, home, "main1.b1-old.b1-d2.b1-d3", "claude", "sd3", tmp)
	btWrite(t, filepath.Join(d3Dir, "parent"), "main1.b1-old.b1-d2\n")

	cases := []struct {
		name    string
		args    []string
		stdin   string
		wantMsg string
	}{
		{"empty-msg", []string{"--scope", "S"}, "", "消息为空（从 stdin 传入，例如 heredoc）"},
		{"unknown-param", []string{"--scope", "S", "--bogus"}, "x", "未知参数：--bogus"},
		{"scope-missing-val", []string{"--scope"}, "x", "--scope 需要参数"},
		{"bad-tag", []string{"--scope", "S", "--name", "bad name"}, "x", "分支标签只能用字母、数字、下划线、连字符：bad name"},
		{"bad-scope", []string{"--scope", "bad scope"}, "x", "作用域只能用字母、数字、点、下划线、连字符（不能是 . 或 ..）：bad scope"},
		{"bad-uses", []string{"--scope", "S", "--uses", "Phone!"}, "x", "--uses 只能是逗号分隔的小写资源名（如 phone,deploy）：Phone!"},
		{"bad-agent", []string{"nope", "--scope", "S"}, "x", "不支持的 agent：nope"},
		{"main-missing", []string{"--scope", "S", "--from", "ghost"}, "x", "主话题不存在：ghost"},
		{"max-depth-exceeded", []string{"--scope", "S", "--from", "main1.b1-old.b1-d2.b1-d3"}, "x", "已达最大嵌套分支深度（3 层，上限 3）"},
		{"inherit-missing", []string{"--scope", "S", "--inherit", "ghost"}, "x", "待继承的源话题不存在：ghost"},
		{"bad-cwd", []string{"--scope", "S", "--cwd", filepath.Join(tmp, "nope")}, "x", "工作目录不存在："},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			a, _, errb := btNewApp(t, tc.stdin)
			rc := a.cmdFork(tc.args)
			if rc != 1 {
				t.Fatalf("rc=%d want 1, stderr=%s", rc, errb.String())
			}
			if !strings.Contains(errb.String(), tc.wantMsg) {
				t.Fatalf("stderr=%q want substring %q", errb.String(), tc.wantMsg)
			}
		})
	}

	t.Run("cli-missing", func(t *testing.T) {
		btMkTopic(t, home, "main2", "claude", "s2", tmp)
		a, _, errb := btNewApp(t, "x")
		t.Setenv("PATH", t.TempDir())
		rc := a.cmdFork([]string{"--from", "main2", "--scope", "S"})
		if rc != 1 || !strings.Contains(errb.String(), "claude 的命令行 claude 没装") {
			t.Fatalf("rc=%d stderr=%s", rc, errb.String())
		}
	})

	t.Run("cold-start-cli-missing-leaves-no-anchor", func(t *testing.T) {
		a, _, errb := btNewApp(t, "x")
		t.Setenv("PATH", t.TempDir())
		rc := a.cmdFork([]string{"claude", "--scope", "S_NOCLI"})
		if rc != 1 || !strings.Contains(errb.String(), "claude 的命令行 claude 没装") {
			t.Fatalf("rc=%d stderr=%s", rc, errb.String())
		}
		if anc := a.readCurrent("S_NOCLI", ".anchor"); anc != "" {
			t.Fatalf("unexpected orphan anchor %q when CLI missing", anc)
		}
	})

	t.Run("worktree-non-git", func(t *testing.T) {
		btFakeClaude(t)
		nonGit := t.TempDir()
		btMkTopic(t, home, "main3", "claude", "s3", nonGit)
		a, _, errb := btNewApp(t, "x")
		rc := a.cmdFork([]string{"--from", "main3", "--scope", "S", "--worktree"})
		if rc != 1 || !strings.Contains(errb.String(), "--worktree 只能在 git 仓库里使用："+nonGit) {
			t.Fatalf("rc=%d stderr=%s", rc, errb.String())
		}
	})

	t.Run("bad-base-ref", func(t *testing.T) {
		btFakeClaude(t)
		repo := btSetupRepo(t)
		btMkTopic(t, home, "main4", "claude", "s4", repo)
		a, _, errb := btNewApp(t, "x")
		rc := a.cmdFork([]string{"--from", "main4", "--scope", "S", "--worktree", "--base", "no-such-ref"})
		if rc != 1 || !strings.Contains(errb.String(), "无效的 --base 引用：no-such-ref") {
			t.Fatalf("rc=%d stderr=%s", rc, errb.String())
		}
	})
}

func TestForkCreatesBranchAndPromptSideEffects(t *testing.T) {
	home := btSetupHome(t)
	btFakeClaude(t)
	repo := btSetupRepo(t)
	mainDir := btMkTopic(t, home, "main1", "claude", "s-main", repo)
	if err := store.AppendTranscript(mainDir, "user", "主一\nline2"); err != nil {
		t.Fatal(err)
	}
	btSetCurrent(t, home, "S", "claude", "main1")

	a, _, errb := btNewApp(t, "画分支地图\n")
	rc := a.cmdFork([]string{"--scope", "S", "--name", "map"})
	b := "main1.b1-map"
	bdir := filepath.Join(home, "topics", b)
	if _, err := os.Stat(bdir); err != nil {
		t.Fatalf("branch dir missing: %v (rc=%d stderr=%s)", err, rc, errb.String())
	}
	if got := brReadFileStripNL(filepath.Join(bdir, "parent")); got != "main1" {
		t.Fatalf("parent=%q", got)
	}
	if got := brReadFileStripNL(filepath.Join(bdir, "task")); got != "画分支地图" {
		t.Fatalf("task=%q", got)
	}
	if !btLinesContain(t, filepath.Join(mainDir, "branches"), b) {
		t.Fatalf("branches file missing %s", b)
	}
	if got := store.ReadTrim(filepath.Join(home, "current", "S", "claude")); got != "main1" {
		t.Fatalf("fork changed current topic to %q", got)
	}
	if !btLinesContain(t, filepath.Join(home, "current", "S", ".topics"), b) {
		t.Fatalf("scope .topics missing branch %s", b)
	}
	if !strings.Contains(errb.String(), "[peer] 新分支 main1.b1-map（主话题 main1；不改当前话题，结束后用 merge 收敛）") {
		t.Fatalf("stderr=%s", errb.String())
	}
	recs := btBoardRecords(t, mainDir)
	foundFork := false
	for _, r := range recs {
		if r["kind"] == "fork" && r["topic"] == b && r["from"] == "tester" && strings.Contains(r["text"].(string), "画分支地图") {
			foundFork = true
		}
	}
	if !foundFork {
		t.Fatalf("fork board record missing: %+v", recs)
	}

	if !btStubbed(errb) {
		if rc != 0 {
			t.Fatalf("rc=%d stderr=%s", rc, errb.String())
		}
		if store.MetaGet(bdir, "agent") != "claude" {
			t.Fatalf("meta agent=%q", store.MetaGet(bdir, "agent"))
		}
		tr, err := os.ReadFile(filepath.Join(bdir, "transcript.md"))
		if err != nil {
			t.Fatal(err)
		}
		ts := string(tr)
		for _, want := range []string{"[并行分支]", "主一", "画分支地图", "## 交付要求"} {
			if !strings.Contains(ts, want) {
				t.Fatalf("transcript missing %q:\n%s", want, ts)
			}
		}
	}

	// Second fork with same tag auto-increments to .b2-map.
	a.LM.ReleaseAll()
	_ = os.Remove(filepath.Join(bdir, "lock"))
	a2, _, errb2 := btNewApp(t, "第二个分支\n")
	rc2 := a2.cmdFork([]string{"--scope", "S", "--name", "map"})
	b2dir := filepath.Join(home, "topics", "main1.b2-map")
	if _, err := os.Stat(b2dir); err != nil {
		t.Fatalf("second fork dir missing: %v (rc=%d stderr=%s)", err, rc2, errb2.String())
	}
	if got := brReadFileStripNL(filepath.Join(b2dir, "task")); got != "第二个分支" {
		t.Fatalf("second task=%q", got)
	}
}

func TestForkWorktreeAndInherit(t *testing.T) {
	home := btSetupHome(t)
	btFakeClaude(t)
	repo := btSetupRepo(t)
	btMkTopic(t, home, "main1", "claude", "s-main", repo)
	srcDir := btMkTopic(t, home, "main1.b1-old", "claude", "s-old", repo)
	btWrite(t, filepath.Join(srcDir, "parent"), "main1\n")
	btWrite(t, filepath.Join(srcDir, "task"), "旧任务\n")
	if err := store.AppendTranscript(srcDir, "user", "旧任务"); err != nil {
		t.Fatal(err)
	}
	if err := store.AppendTranscript(srcDir, "claude", "旧回答"); err != nil {
		t.Fatal(err)
	}
	btSetCurrent(t, home, "S", "claude", "main1")

	a, _, errb := btNewApp(t, "接续已关闭分支的思路\n")
	rc := a.cmdFork([]string{"--inherit", "main1.b1-old", "--scope", "S", "--name", "inh", "--worktree", "--base", "HEAD"})
	b := "main1.b2-inh"
	bdir := filepath.Join(home, "topics", b)
	if _, err := os.Stat(bdir); err != nil {
		t.Fatalf("branch dir missing: %v stderr=%s", err, errb.String())
	}
	if got := brReadFileStripNL(filepath.Join(bdir, "parent")); got != "main1" {
		t.Fatalf("inherit branch parent=%q want main1", got)
	}
	wf := filepath.Join(bdir, "worktree")
	if _, err := os.Stat(wf); err != nil {
		t.Fatalf("worktree marker missing: %v", err)
	}
	info := gitwt.ReadInfo(bdir)
	if info.Branch != "peer/"+b {
		t.Fatalf("wt branch=%q", info.Branch)
	}
	if !strings.HasPrefix(info.Path, filepath.Join(home, "worktrees")) {
		t.Fatalf("wt path=%q", info.Path)
	}
	if info.Repo != btReal(t, repo) || info.BaseRef != "HEAD" || len(info.BaseSHA) != 40 {
		t.Fatalf("wt info=%+v", info)
	}
	if !brIsDir(info.Path) {
		t.Fatalf("wt dir missing: %s", info.Path)
	}
	if out := btGit(t, repo, "status", "--porcelain"); out != "" {
		t.Fatalf("main repo dirty after fork --worktree: %q", out)
	}
	if refOut := btGit(t, repo, "show-ref", "--verify", "refs/heads/"+info.Branch); refOut == "" {
		t.Fatalf("branch ref missing")
	}
	if got := brReadFileStripNL(filepath.Join(bdir, "task")); got != "接续已关闭分支的思路" {
		t.Fatalf("task=%q", got)
	}
	recs := btBoardRecords(t, filepath.Join(home, "topics", "main1"))
	found := false
	for _, r := range recs {
		if r["kind"] == "fork" && strings.Contains(r["text"].(string), "[branch=peer/"+b+"]") {
			found = true
		}
	}
	if !found {
		t.Fatalf("fork board text missing branch suffix: %+v", recs)
	}
	if !strings.Contains(errb.String(), "worktree="+info.Path+" 分支="+info.Branch+"；结束后用 merge --land 收敛") {
		t.Fatalf("stderr=%s", errb.String())
	}

	if !btStubbed(errb) {
		if rc != 0 {
			t.Fatalf("rc=%d stderr=%s", rc, errb.String())
		}
		if store.MetaGet(bdir, "cwd") != info.Path {
			t.Fatalf("meta cwd=%q want worktree %q", store.MetaGet(bdir, "cwd"), info.Path)
		}
		tr, _ := os.ReadFile(filepath.Join(bdir, "transcript.md"))
		ts := string(tr)
		for _, want := range []string{"（继承自 main1.b1-old 上下文）", "旧任务", "旧回答", "隔离工作树（Worktree）", "接续已关闭分支的思路"} {
			if !strings.Contains(ts, want) {
				t.Fatalf("worktree fork transcript missing %q:\n%s", want, ts)
			}
		}
	}
}

func TestForkMetaPersistence(t *testing.T) {
	home := btSetupHome(t)
	btFakeClaude(t)
	repo := btSetupRepo(t)
	btMkTopic(t, home, "main1", "claude", "s-main", repo)
	srcDir := btMkTopic(t, home, "main1.b1-old", "claude", "s-old", repo)
	btWrite(t, filepath.Join(srcDir, "parent"), "main1\n")
	btWrite(t, filepath.Join(srcDir, "task"), "旧任务\n")
	btSetCurrent(t, home, "S", "claude", "main1")

	a, _, errb := btNewApp(t, "只读继承分支\n")
	if rc := a.cmdFork([]string{"--inherit", "main1.b1-old", "--scope", "S", "--name", "ro", "--readonly"}); rc != 0 {
		t.Fatalf("readonly fork rc=%d stderr=%s", rc, errb.String())
	}
	bdir := filepath.Join(home, "topics", "main1.b2-ro")
	raw, err := os.ReadFile(filepath.Join(bdir, "fork_meta"))
	if err != nil {
		t.Fatalf("fork_meta missing: %v", err)
	}
	roLines := strings.Split(strings.TrimSuffix(string(raw), "\n"), "\n")
	if len(roLines) != 4 || roLines[0] != "mode=readonly" || roLines[1] != "readonly=1" || roLines[2] != "inherit=main1.b1-old" {
		t.Fatalf("fork_meta=%q want mode/readonly/inherit then created", string(raw))
	}
	roCreated := btForkMetaCreated(t, roLines[3])
	meta := store.ParseKV(filepath.Join(bdir, "meta"))
	if meta["agent"] != "claude" || meta["cwd"] != repo {
		t.Fatalf("meta=%v", meta)
	}
	if meta["created"] == roCreated {
		t.Fatalf("fork_meta created leaked into meta: %v", meta)
	}
	for _, key := range []string{"mode", "readonly", "inherit"} {
		if _, ok := meta[key]; ok {
			t.Fatalf("fork_meta key %q leaked into meta: %v", key, meta)
		}
	}
	a.LM.ReleaseAll()
	_ = os.Remove(filepath.Join(bdir, "lock"))

	a2, _, errb2 := btNewApp(t, "工作树分支\n")
	if rc := a2.cmdFork([]string{"--inherit", "main1.b1-old", "--scope", "S", "--name", "wt", "--worktree"}); rc != 0 {
		t.Fatalf("worktree fork rc=%d stderr=%s", rc, errb2.String())
	}
	wtDir := filepath.Join(home, "topics", "main1.b3-wt")
	rawWt, err := os.ReadFile(filepath.Join(wtDir, "fork_meta"))
	if err != nil {
		t.Fatalf("worktree fork_meta missing: %v", err)
	}
	wtLines := strings.Split(strings.TrimSuffix(string(rawWt), "\n"), "\n")
	if len(wtLines) != 3 || wtLines[0] != "mode=worktree" || wtLines[1] != "inherit=main1.b1-old" {
		t.Fatalf("worktree fork_meta=%q want mode/inherit then created", string(rawWt))
	}
	btForkMetaCreated(t, wtLines[2])
	a2.LM.ReleaseAll()
	_ = os.Remove(filepath.Join(wtDir, "lock"))

	a3, _, errb3 := btNewApp(t, "共享分支\n")
	if rc := a3.cmdFork([]string{"--scope", "S", "--name", "sh"}); rc != 0 {
		t.Fatalf("shared fork rc=%d stderr=%s", rc, errb3.String())
	}
	shDir := filepath.Join(home, "topics", "main1.b4-sh")
	rawSh, err := os.ReadFile(filepath.Join(shDir, "fork_meta"))
	if err != nil {
		t.Fatalf("shared fork_meta missing: %v", err)
	}
	shLines := strings.Split(strings.TrimSuffix(string(rawSh), "\n"), "\n")
	if len(shLines) != 2 || shLines[0] != "mode=shared" {
		t.Fatalf("shared fork_meta=%q", string(rawSh))
	}
	btForkMetaCreated(t, shLines[1])
}

func btForkMetaCreated(t *testing.T, line string) string {
	t.Helper()
	if !strings.HasPrefix(line, "created=") {
		t.Fatalf("fork_meta missing created line: %q", line)
	}
	value := strings.TrimPrefix(line, "created=")
	if _, err := time.Parse(time.RFC3339, value); err != nil {
		t.Fatalf("fork_meta created=%q is not RFC3339: %v", value, err)
	}
	return value
}

func TestBrForkHelpersExact(t *testing.T) {
	src := t.TempDir()
	content := "## t · user\n\n> 第一行\n> 中文测试记录\n"
	btWrite(t, filepath.Join(src, "transcript.md"), content)

	if got := brForkContext(src, 1, 3); got != "记录" {
		t.Fatalf("tail-1 chars-3 = %q want 记录", got)
	}
	if got := brForkContext(src, 1, 5); got != "测试记录" {
		t.Fatalf("tail-1 chars-5 = %q want 测试记录", got)
	}
	if got := brForkContext(src, 200, 16000); got != "## t · user\n\n第一行\n中文测试记录" {
		t.Fatalf("full context=%q", got)
	}
	if got := brForkContext(src, 200, 0); got != "" {
		t.Fatalf("chars=0 context=%q", got)
	}
	if got := brForkContext(t.TempDir(), 200, 16000); got != "" {
		t.Fatalf("missing transcript context=%q", got)
	}

	prompt := brForkPrompt("main1", "（继承自 src 上下文）", "src", "ctxbody", "taskbody", "")
	want := "[并行分支] 你在一个新会话里接手主话题 main1 分出的一个子任务（继承自 src 上下文）；如需查看其他并行成员进展，可运行 peer read main1（发布关键结论可运行 peer post --topic main1）。\n\n## 源话题（src）最近的记录（背景，按时间顺序，可能被截断）\n\nctxbody\n\n## 本分支任务\n\ntaskbody\n\n## 交付要求\n\n" + brForkDeliverable
	if prompt != want {
		t.Fatalf("prompt mismatch:\n got=%q\nwant=%q", prompt, want)
	}

	base := "0123456789abcdef0123456789abcdef01234567"
	wt := brWorktreeNote("/wt/dir", "peer/b1", base)
	wantWt := "\n\n## 隔离工作树（Worktree）\n\n你在独立 git worktree（目录：/wt/dir，分支：peer/b1，基线：0123456789ab）里工作：\n- 所有代码改动完成后直接 git commit 到当前分支（peer/b1），不要切分支、不要改主工作树、不要 push。\n- 完成后由协调方执行合并与清理。"
	if wt != wantWt {
		t.Fatalf("worktree note mismatch:\n got=%q\nwant=%q", wt, wantWt)
	}

	singleEmpty := brSingleMergeMsg("b1", "claude", "s1", 2, "task1", "ans1", "", "/p/b1")
	wantSingleEmpty := "[分支合并] 并行分支 b1（claude，会话 s1，2 轮）已结束。把下面的结果并入你的上下文，之后与它相关的追问都在本会话进行。只需回复：确认收到、它和你手上的工作有没有冲突（文件、结论）、需要协调方注意的点；不要重做分支的工作。\n\n## 分支任务\n\ntask1\n\n## 分支最终回答\n\nans1\n\n\n（分支完整记录：/p/b1/transcript.md）"
	if singleEmpty != wantSingleEmpty {
		t.Fatalf("single merge msg (notes empty) mismatch:\n got=%q\nwant=%q", singleEmpty, wantSingleEmpty)
	}
	singleNotes := brSingleMergeMsg("b1", "claude", "s1", 2, "task1", "ans1", "核对意见", "/p/b1")
	wantSingleNotes := "[分支合并] 并行分支 b1（claude，会话 s1，2 轮）已结束。把下面的结果并入你的上下文，之后与它相关的追问都在本会话进行。只需回复：确认收到、它和你手上的工作有没有冲突（文件、结论）、需要协调方注意的点；不要重做分支的工作。\n\n## 分支任务\n\ntask1\n\n## 分支最终回答\n\nans1\n\n## 协调方核对意见\n\n核对意见\n\n（分支完整记录：/p/b1/transcript.md）"
	if singleNotes != wantSingleNotes {
		t.Fatalf("single merge msg (notes) mismatch:\n got=%q\nwant=%q", singleNotes, wantSingleNotes)
	}

	digestMsg := brBatchMergeMsg(2, "b1(claude), b2(codex:未产出)", "", "摘要正文", true)
	wantDigest := "[分支汇总合并] 共 2 个并行分支已归档（b1(claude), b2(codex:未产出)）。把以下经协调方核对去噪后的综合结论并入你的上下文，后续推进以此为准；只需回复确认收到、与当前工作的衔接或冲突点，不要重做分支工作。\n\n## 综合结论与关键证据\n\n摘要正文"
	if digestMsg != wantDigest {
		t.Fatalf("digest msg mismatch:\n got=%q\nwant=%q", digestMsg, wantDigest)
	}
	body := "\n### b1（claude，2 轮）\n任务：任务1\n\n结论：\n回答1\n"
	batchMsg := brBatchMergeMsg(2, "b1(claude), b2(codex)", body, "", false)
	wantBatch := "[批量分支合并] 共 2 个并行分支已结束（b1(claude), b2(codex)）。把以下各分支结论并入你的上下文；只需回复确认收到、有无冲突及注意点，不要重做分支工作。\n" + body
	if batchMsg != wantBatch {
		t.Fatalf("batch msg mismatch:\n got=%q\nwant=%q", batchMsg, wantBatch)
	}
	batchNotes := brBatchMergeMsg(2, "b1(claude), b2(codex)", body, "核对", false)
	if batchNotes != wantBatch+"\n## 协调方核对意见\n\n核对" {
		t.Fatalf("batch notes msg=%q", batchNotes)
	}
}

func TestBrGitMainTop(t *testing.T) {
	repo := btSetupRepo(t)
	sub := filepath.Join(repo, "sub")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	wantRepo := btReal(t, repo)
	if got := brGitMainTop(repo); got != wantRepo {
		t.Fatalf("main top=%q want %q", got, wantRepo)
	}
	if got := brGitMainTop(sub); got != wantRepo {
		t.Fatalf("sub top=%q want %q", got, wantRepo)
	}
	// Linked worktree resolves to the main repo root.
	wt := filepath.Join(t.TempDir(), "wt")
	btGit(t, repo, "worktree", "add", "-b", "wt-test", wt, "HEAD")
	if got := brGitMainTop(wt); got != wantRepo {
		t.Fatalf("linked worktree top=%q want %q", got, wantRepo)
	}
	// Non-git directory resolves to canonical absolute path.
	nonGit := t.TempDir()
	if got := brGitMainTop(nonGit); got != btReal(t, nonGit) {
		t.Fatalf("non-git top=%q want %q", got, btReal(t, nonGit))
	}
}

// ---------- merge tests ----------

func TestMergeCheckAndLand(t *testing.T) {
	home := btSetupHome(t)
	repo := btSetupRepo(t)
	btMkTopic(t, home, "main1", "claude", "s-main", repo)
	btSetCurrent(t, home, "S", "claude", "main1")

	b := "main1.b1-wt"
	if _, err := gitwt.Create(store.LoadConfig(), b, repo, "HEAD"); err != nil {
		t.Fatalf("gitwt.Create: %v", err)
	}
	bdir := filepath.Join(home, "topics", b)
	btWrite(t, filepath.Join(bdir, "parent"), "main1\n")
	if err := store.MetaWrite(bdir, "claude", "s-b", repo); err != nil {
		t.Fatal(err)
	}
	btWrite(t, filepath.Join(bdir, "task"), "任务1\n")
	if err := store.AppendTranscript(bdir, "claude", "回答1"); err != nil {
		t.Fatal(err)
	}
	info := gitwt.ReadInfo(bdir)

	// Clean preflight.
	a, out, errb := btNewApp(t, "")
	if rc := a.cmdMerge([]string{b, "--scope", "S", "--check"}); rc != 0 {
		t.Fatalf("clean check rc=%d out=%s err=%s", rc, out.String(), errb.String())
	}
	wantCheck := "分支 " + b + "：branch=" + info.Branch + " ahead=0 dirty=0 check=clean\n"
	if out.String() != wantCheck {
		t.Fatalf("check output=%q want %q", out.String(), wantCheck)
	}

	// Dirty worktree blocks check.
	btWrite(t, filepath.Join(info.Path, "uncommitted.txt"), "dirty\n")
	a, out, errb = btNewApp(t, "")
	if rc := a.cmdMerge([]string{b, "--scope", "S", "--check"}); rc != 1 {
		t.Fatalf("dirty check rc=%d", rc)
	}
	if !strings.Contains(out.String(), "dirty=1 check=blocked") || !strings.Contains(out.String(), "未提交改动") {
		t.Fatalf("dirty check output=%q", out.String())
	}

	// Land refuses dirty worktree and keeps files.
	a, _, errb = btNewApp(t, "")
	if rc := a.cmdMerge([]string{b, "--scope", "S", "--land"}); rc != 1 {
		t.Fatalf("dirty land rc=%d", rc)
	}
	if !strings.Contains(errb.String(), "还有 1 个未提交文件；先用 ask "+b+" 让它提交或清理后再 --land") {
		t.Fatalf("dirty land stderr=%q", errb.String())
	}
	if !brIsDir(info.Path) || brFileExists(filepath.Join(bdir, "merged")) {
		t.Fatalf("dirty land did not preserve worktree")
	}

	// Commit a change -> check clean.
	_ = os.Remove(filepath.Join(info.Path, "uncommitted.txt"))
	btWrite(t, filepath.Join(info.Path, "feat1.txt"), "feature1\n")
	btGit(t, info.Path, "add", "feat1.txt")
	btGit(t, info.Path, "commit", "-m", "add feat1")
	a, out, errb = btNewApp(t, "")
	if rc := a.cmdMerge([]string{b, "--scope", "S", "--check"}); rc != 0 {
		t.Fatalf("committed check rc=%d out=%s err=%s", rc, out.String(), errb.String())
	}
	if !strings.Contains(out.String(), "ahead=1 dirty=0 check=clean") {
		t.Fatalf("committed check out=%q", out.String())
	}

	// Running branch blocks check with exact stdout message.
	btWriteLock(t, bdir, os.Getpid())
	a, out, _ = btNewApp(t, "")
	if rc := a.cmdMerge([]string{b, "--scope", "S", "--check"}); rc != 1 {
		t.Fatalf("running check rc=%d", rc)
	}
	if !strings.Contains(out.String(), "分支 "+b+"：仍有轮次在跑") {
		t.Fatalf("running check out=%q", out.String())
	}
	_ = os.RemoveAll(filepath.Join(bdir, "lock"))

	// Land + digest archive (local, no runAsk).
	a, out, errb = btNewApp(t, "综合摘要正文\n")
	if rc := a.cmdMerge([]string{b, "--scope", "S", "--land", "--digest", "--no-ask"}); rc != 0 {
		t.Fatalf("land rc=%d out=%s err=%s", rc, out.String(), errb.String())
	}
	if got, err := os.ReadFile(filepath.Join(repo, "feat1.txt")); err != nil || string(got) != "feature1\n" {
		t.Fatalf("merged file=%q err=%v", got, err)
	}
	if brExists(info.Path) {
		t.Fatalf("worktree dir should be removed after --land")
	}
	if store.WtGet(bdir, "cleaned") == "" {
		t.Fatalf("cleaned marker missing: %+v", gitwt.ReadInfo(bdir))
	}
	if !brFileExists(filepath.Join(bdir, "merged")) {
		t.Fatalf("merged marker missing")
	}
	st := store.StateRead(bdir)
	if st == nil || st.Status != "merged" || st.Worktree != "" {
		t.Fatalf("state=%+v", st)
	}
	tr, _ := os.ReadFile(filepath.Join(filepath.Join(home, "topics", "main1"), "transcript.md"))
	if !strings.Contains(string(tr), "综合摘要正文") || !strings.Contains(string(tr), "tester（汇总归档）") {
		t.Fatalf("parent transcript missing digest archive:\n%s", tr)
	}
	if !strings.Contains(out.String(), "已归档 1 个分支回 main1") {
		t.Fatalf("archive stdout=%q", out.String())
	}
	if !strings.Contains(errb.String(), "[peer] 已合并 1 个分支回 main1") {
		t.Fatalf("archive stderr=%q", errb.String())
	}

	// Repeat merge fails (already merged).
	a, _, errb = btNewApp(t, "")
	if rc := a.cmdMerge([]string{b, "--scope", "S"}); rc != 1 {
		t.Fatalf("repeat merge rc=%d", rc)
	}
	if !strings.Contains(errb.String(), "已在 ") || !strings.Contains(errb.String(), " 合并过") {
		t.Fatalf("repeat merge stderr=%q", errb.String())
	}
}

func TestMergeLandConflictRollback(t *testing.T) {
	home := btSetupHome(t)
	repo := btSetupRepo(t)
	btWrite(t, filepath.Join(repo, "shared.txt"), "base\n")
	btGit(t, repo, "add", "shared.txt")
	btGit(t, repo, "commit", "-m", "add shared")
	btMkTopic(t, home, "main1", "claude", "s-main", repo)
	btSetCurrent(t, home, "S", "claude", "main1")

	mkBranch := func(tag, content string) (string, string) {
		b := "main1.b1-" + tag
		if _, err := gitwt.Create(store.LoadConfig(), b, repo, "HEAD"); err != nil {
			t.Fatalf("Create %s: %v", b, err)
		}
		bdir := filepath.Join(home, "topics", b)
		btWrite(t, filepath.Join(bdir, "parent"), "main1\n")
		if err := store.MetaWrite(bdir, "claude", "s-"+tag, repo); err != nil {
			t.Fatal(err)
		}
		btWrite(t, filepath.Join(bdir, "task"), "任务"+tag+"\n")
		if err := store.AppendTranscript(bdir, "claude", "回答"+tag); err != nil {
			t.Fatal(err)
		}
		info := gitwt.ReadInfo(bdir)
		btWrite(t, filepath.Join(info.Path, "shared.txt"), content)
		btGit(t, info.Path, "add", "shared.txt")
		btGit(t, info.Path, "commit", "-m", "edit "+tag)
		return b, info.Path
	}
	b1, _ := mkBranch("c1", "from-c1\n")
	b2, wt2 := mkBranch("c2", "from-c2\n")

	a, _, errb := btNewApp(t, "")
	rc := a.cmdMerge([]string{b1, b2, "--land", "--no-ask", "--scope", "S"})
	if rc != 1 {
		t.Fatalf("land conflict rc=%d stderr=%s", rc, errb.String())
	}
	if !strings.Contains(errb.String(), "合入主仓库会冲突") || !strings.Contains(errb.String(), "多分支 --land 在 "+b2+" 处失败") {
		t.Fatalf("stderr=%q", errb.String())
	}
	if !strings.Contains(errb.String(), "此前已合入主仓的分支（"+b1+"）已补记 merged") {
		t.Fatalf("rollback summary missing: %q", errb.String())
	}
	if got, _ := os.ReadFile(filepath.Join(repo, "shared.txt")); string(got) != "from-c1\n" {
		t.Fatalf("repo shared=%q", got)
	}
	if !brFileExists(filepath.Join(home, "topics", b1, "merged")) {
		t.Fatalf("first landed branch not marked merged")
	}
	if brFileExists(filepath.Join(home, "topics", b2, "merged")) {
		t.Fatalf("conflicting branch must not be marked merged")
	}
	if !brIsDir(wt2) {
		t.Fatalf("conflicting branch worktree should remain")
	}
	st := store.StateRead(filepath.Join(home, "topics", b1))
	if st == nil || st.Status != "merged" || !strings.Contains(st.Summary, "同批后续分支 "+b2+" 合入失败") {
		t.Fatalf("first state=%+v", st)
	}
	recs := btBoardRecords(t, filepath.Join(home, "topics", "main1"))
	found := false
	for _, r := range recs {
		if r["kind"] == "merge" && r["from"] == "merge-land" && r["topic"] == b1 && strings.Contains(r["text"].(string), "冲突中止") {
			found = true
		}
	}
	if !found {
		t.Fatalf("merge-land board post missing: %+v", recs)
	}
}

func TestMergeCleanupFlag(t *testing.T) {
	home := btSetupHome(t)
	repo := btSetupRepo(t)
	btMkTopic(t, home, "main1", "claude", "s-main", repo)
	b := "main1.b1-cl"
	if _, err := gitwt.Create(store.LoadConfig(), b, repo, "HEAD"); err != nil {
		t.Fatal(err)
	}
	bdir := filepath.Join(home, "topics", b)
	btWrite(t, filepath.Join(bdir, "parent"), "main1\n")
	if err := store.MetaWrite(bdir, "claude", "s-b", repo); err != nil {
		t.Fatal(err)
	}
	btWrite(t, filepath.Join(bdir, "task"), "任务\n")
	if err := store.AppendTranscript(bdir, "claude", "回答"); err != nil {
		t.Fatal(err)
	}
	info := gitwt.ReadInfo(bdir)

	a, out, errb := btNewApp(t, "")
	if rc := a.cmdMerge([]string{b, "--no-ask", "--cleanup", "--scope", "S"}); rc != 0 {
		t.Fatalf("cleanup merge rc=%d out=%s err=%s", rc, out.String(), errb.String())
	}
	if brExists(info.Path) {
		t.Fatalf("cleanup should remove worktree")
	}
	if store.WtGet(bdir, "cleaned") == "" {
		t.Fatalf("cleaned marker missing")
	}
	if !brFileExists(filepath.Join(bdir, "merged")) {
		t.Fatalf("merged marker missing")
	}
	tr, _ := os.ReadFile(filepath.Join(filepath.Join(home, "topics", "main1"), "transcript.md"))
	if !strings.Contains(string(tr), "[批量分支合并]") || !strings.Contains(string(tr), "任务") || !strings.Contains(string(tr), "回答") {
		t.Fatalf("batch archive transcript:\n%s", tr)
	}
}

func TestMergeSingleBranchErrorsAndBatchLocal(t *testing.T) {
	home := btSetupHome(t)
	tmp := t.TempDir()
	mainDir := btMkTopic(t, home, "main1", "claude", "s-main", tmp)

	mkBranch := func(topic, parent, agent, session string, withMeta, withAnswer bool) string {
		d := filepath.Join(home, "topics", topic)
		if err := os.MkdirAll(filepath.Join(d, "raw"), 0o755); err != nil {
			t.Fatal(err)
		}
		btWrite(t, filepath.Join(d, "parent"), parent+"\n")
		btWrite(t, filepath.Join(d, "task"), "任务-"+topic+"\n")
		if withMeta {
			if err := store.MetaWrite(d, agent, session, tmp); err != nil {
				t.Fatal(err)
			}
		}
		if withAnswer {
			btWrite(t, filepath.Join(d, "raw", "001-"+agent+".log"), "raw\n")
			if err := store.AppendTranscript(d, agent, "回答-"+topic); err != nil {
				t.Fatal(err)
			}
		}
		return d
	}

	b1 := mkBranch("main1.b1-ok", "main1", "claude", "s-b1", true, true)

	checkErr := func(t *testing.T, args []string, stdin, want string) (int, string, string) {
		t.Helper()
		a, out, errb := btNewApp(t, stdin)
		rc := a.cmdMerge(args)
		if rc != 1 {
			t.Fatalf("rc=%d want 1, out=%q err=%q", rc, out.String(), errb.String())
		}
		if !strings.Contains(errb.String(), want) {
			t.Fatalf("stderr=%q want substring %q", errb.String(), want)
		}
		return rc, out.String(), errb.String()
	}

	checkErr(t, []string{}, "", "merge 需要分支话题名，或传 --unmerged")
	checkErr(t, []string{"--bogus"}, "", "未知参数：--bogus")
	checkErr(t, []string{"--scope"}, "", "--scope 需要参数")
	checkErr(t, []string{"--from"}, "", "--from 需要参数")
	checkErr(t, []string{"--model"}, "", "--model 需要参数")
	checkErr(t, []string{"main1", "--scope", "S"}, "", "main1 不是分支（只能合并 fork 出来的话题）")
	checkErr(t, []string{"ghost", "--scope", "S"}, "", "ghost 不是分支（只能合并 fork 出来的话题）")
	checkErr(t, []string{"--unmerged", "main1.b1-ok", "--scope", "S"}, "", "merge 不能同时传分支名和 --unmerged")
	checkErr(t, []string{"main1.b1-ok", "--from", "other", "--scope", "S"}, "", "分支 main1.b1-ok 属于 main1，不属于 other")

	// Branch without meta.
	mkBranch("main1.b1-nometa", "main1", "claude", "", false, false)
	checkErr(t, []string{"main1.b1-nometa", "--scope", "S"}, "", "分支 main1.b1-nometa 还没跑成，没有可合并的结果")

	// Branch with meta but no valid answer.
	mkBranch("main1.b1-noans", "main1", "claude", "s-na", true, false)
	checkErr(t, []string{"main1.b1-noans", "--scope", "S"}, "", "分支 main1.b1-noans 没有正常回答，没有可合并的结果")

	// Branch currently running.
	btWriteLock(t, filepath.Join(home, "topics", "main1.b1-ok"), os.Getpid())
	checkErr(t, []string{"main1.b1-ok", "--scope", "S"}, "", "分支 main1.b1-ok 还有轮次在进行，等它结束再合并")
	_ = os.RemoveAll(filepath.Join(home, "topics", "main1.b1-ok", "lock"))

	// Already merged branch.
	mkBranch("main1.b1-done", "main1", "claude", "s-done", true, true)
	btWrite(t, filepath.Join(home, "topics", "main1.b1-done", "merged"), "2026-12-22 10:00:00 CST\n")
	checkErr(t, []string{"main1.b1-done", "--scope", "S"}, "", "分支 main1.b1-done 已在 2026-12-22 10:00:00 CST 合并过")

	// --digest requires stdin summary.
	checkErr(t, []string{"main1.b1-ok", "--digest", "--scope", "S"}, "", "merge --digest 需要从 stdin 传入提炼后的综合摘要")
	checkErr(t, []string{"main1.b1-ok", "--digest", "--scope", "S"}, "   \n", "merge --digest 需要从 stdin 传入提炼后的综合摘要")

	// --digest with no valid answer => cannot archive.
	checkErr(t, []string{"main1.b1-noans", "--digest", "--scope", "S"}, "摘要", "待合并分支均无有效回答，无法归档")

	// --check on non-branch and running branch.
	checkErr(t, []string{"main1", "--check", "--scope", "S"}, "", "main1 不是分支")
	btWriteLock(t, filepath.Join(home, "topics", "main1.b1-ok"), os.Getpid())
	a, out, errb := btNewApp(t, "")
	if rc := a.cmdMerge([]string{"main1.b1-ok", "--check", "--scope", "S"}); rc != 1 {
		t.Fatalf("check running rc=%d", rc)
	}
	if !strings.Contains(out.String(), "分支 main1.b1-ok：仍有轮次在跑") {
		t.Fatalf("check running out=%q", out.String())
	}
	_ = os.RemoveAll(filepath.Join(home, "topics", "main1.b1-ok", "lock"))

	// Batch no-ask on active parent archives locally with zero runAsk.
	a, out, errb = btNewApp(t, "")
	if rc := a.cmdMerge([]string{"main1.b1-ok", "--no-ask", "--scope", "S"}); rc != 0 {
		t.Fatalf("no-ask archive rc=%d out=%s err=%s", rc, out.String(), errb.String())
	}
	if !strings.Contains(out.String(), "已归档 1 个分支回 main1\n") {
		t.Fatalf("stdout=%q", out.String())
	}
	if !strings.Contains(errb.String(), "[peer] 已合并 1 个分支回 main1") {
		t.Fatalf("stderr=%q", errb.String())
	}
	if !brFileExists(filepath.Join(b1, "merged")) {
		t.Fatalf("merged marker missing")
	}
	if st := store.StateRead(b1); st == nil || st.Status != "merged" {
		t.Fatalf("state=%+v", st)
	}
	tr, _ := os.ReadFile(filepath.Join(mainDir, "transcript.md"))
	ts := string(tr)
	if !strings.Contains(ts, "tester（汇总归档）") || !strings.Contains(ts, "[批量分支合并]") ||
		!strings.Contains(ts, "### main1.b1-ok（claude，1 轮）") || !strings.Contains(ts, "回答-main1.b1-ok") {
		t.Fatalf("parent transcript:\n%s", ts)
	}

	// Cross-parent batch merge is rejected without touching merged markers.
	mkBranch("main1.b2-x", "main1", "claude", "s-x", true, true)
	mkBranch("main2.b1-y", "main2", "claude", "s-y", true, true)
	btMkTopic(t, home, "main2", "claude", "s-main2", tmp)
	checkErr(t, []string{"main1.b2-x", "main2.b1-y", "--no-ask", "--scope", "S"}, "", "不能一次合并不同主话题的分支：main1 与 main2")
	if brFileExists(filepath.Join(home, "topics", "main1.b2-x", "merged")) || brFileExists(filepath.Join(home, "topics", "main2.b1-y", "merged")) {
		t.Fatalf("cross-parent merge polluted merged markers")
	}

	// Anchor parent auto local archive (no --no-ask needed).
	anc := btMkTopic(t, home, "anchor1", "claude", "anchor", tmp)
	mkBranch("anchor1.b1-a", "anchor1", "claude", "s-a", true, true)
	btWrite(t, filepath.Join(anc, "branches"), "anchor1.b1-a\n")
	a, out, errb = btNewApp(t, "核对意见\n")
	if rc := a.cmdMerge([]string{"anchor1.b1-a", "--scope", "S"}); rc != 0 {
		t.Fatalf("anchor merge rc=%d out=%s err=%s", rc, out.String(), errb.String())
	}
	if !strings.Contains(out.String(), "已归档 1 个分支回 anchor1") {
		t.Fatalf("anchor stdout=%q", out.String())
	}
	tr, _ = os.ReadFile(filepath.Join(anc, "transcript.md"))
	if !strings.Contains(string(tr), "[批量分支合并]") || !strings.Contains(string(tr), "## 协调方核对意见") || !strings.Contains(string(tr), "核对意见") {
		t.Fatalf("anchor transcript:\n%s", tr)
	}
}

func TestMergeUnmergedResolution(t *testing.T) {
	home := btSetupHome(t)
	tmp := t.TempDir()

	// No candidate main topic in scope.
	btMkTopic(t, home, "mainNone", "claude", "s", tmp)
	btWrite(t, filepath.Join(home, "topics", "mainNone", "branches"), "mainNone.b1-a\n")
	btWrite(t, filepath.Join(home, "current", "S", ".topics"), "mainNone\n")
	a, _, errb := btNewApp(t, "摘要\n")
	if rc := a.cmdMerge([]string{"--unmerged", "--digest", "--scope", "S"}); rc != 1 {
		t.Fatalf("rc=%d", rc)
	}
	if !strings.Contains(errb.String(), "作用域 S 里没有带未合并分支的主话题（可用 --from 指定）") {
		t.Fatalf("stderr=%q", errb.String())
	}

	// --from pointing to a branch.
	btMkTopic(t, home, "mainU", "claude", "s-u", tmp)
	ub := filepath.Join(home, "topics", "mainU.b1-u1")
	btWrite(t, filepath.Join(ub, "parent"), "mainU\n")
	if err := store.MetaWrite(ub, "claude", "s-u1", tmp); err != nil {
		t.Fatal(err)
	}
	btWrite(t, filepath.Join(ub, "task"), "任务u1\n")
	if err := store.AppendTranscript(ub, "claude", "回答u1"); err != nil {
		t.Fatal(err)
	}
	btWrite(t, filepath.Join(home, "topics", "mainU", "branches"), "mainU.b1-u1\n")
	a, _, errb = btNewApp(t, "")
	if rc := a.cmdMerge([]string{"--unmerged", "--from", "mainU.b1-u1", "--scope", "S"}); rc != 1 {
		t.Fatalf("rc=%d", rc)
	}
	if !strings.Contains(errb.String(), "mainU.b1-u1 本身是分支，不能作为 --from 主话题") {
		t.Fatalf("stderr=%q", errb.String())
	}

	// No branches file.
	btMkTopic(t, home, "mainNoBr", "claude", "s-nb", tmp)
	a, _, errb = btNewApp(t, "")
	if rc := a.cmdMerge([]string{"--unmerged", "--from", "mainNoBr", "--scope", "S"}); rc != 1 {
		t.Fatalf("rc=%d", rc)
	}
	if !strings.Contains(errb.String(), "主话题 mainNoBr 没有任何分支") {
		t.Fatalf("stderr=%q", errb.String())
	}

	// All branches merged or closed => none pending.
	btWrite(t, filepath.Join(home, "topics", "mainNoBr", "branches"), "mainU.b1-u1\nmainU.b1-closed\n")
	btWrite(t, filepath.Join(home, "topics", "mainU.b1-u1", "merged"), "ts\n")
	closedDir := filepath.Join(home, "topics", "mainU.b1-closed")
	btWrite(t, filepath.Join(closedDir, "parent"), "mainU\n")
	btWrite(t, filepath.Join(closedDir, "closed"), "ts\n")
	a, _, errb = btNewApp(t, "")
	if rc := a.cmdMerge([]string{"--unmerged", "--from", "mainNoBr", "--scope", "S"}); rc != 1 {
		t.Fatalf("rc=%d", rc)
	}
	if !strings.Contains(errb.String(), "主话题 mainNoBr 没有待合并的分支") {
		t.Fatalf("stderr=%q", errb.String())
	}

	// Successful --unmerged resolution via active main topic.
	btWrite(t, filepath.Join(home, "topics", "mainU.b1-u1", "merged"), "") // keep merged marker
	_ = os.Remove(filepath.Join(home, "topics", "mainU.b1-u1", "merged"))
	btSetCurrent(t, home, "S2", "claude", "mainU")
	btWrite(t, filepath.Join(home, "current", "S2", ".topics"), "mainU\nmainU.b1-u1\n")
	a, out, errb := btNewApp(t, "")
	if rc := a.cmdMerge([]string{"--unmerged", "--no-ask", "--scope", "S2"}); rc != 0 {
		t.Fatalf("unmerged archive rc=%d out=%s err=%s", rc, out.String(), errb.String())
	}
	if !strings.Contains(out.String(), "已归档 1 个分支回 mainU") {
		t.Fatalf("stdout=%q", out.String())
	}
	if !brFileExists(filepath.Join(ub, "merged")) {
		t.Fatalf("branch not marked merged")
	}

	// Anchor auto-location from .topics when active main topic has no pending branches.
	anc := btMkTopic(t, home, "anchorZ", "claude", "anchor", tmp)
	zb := filepath.Join(home, "topics", "anchorZ.b1-z")
	btWrite(t, filepath.Join(zb, "parent"), "anchorZ\n")
	if err := store.MetaWrite(zb, "claude", "s-z", tmp); err != nil {
		t.Fatal(err)
	}
	btWrite(t, filepath.Join(zb, "task"), "任务z\n")
	if err := store.AppendTranscript(zb, "claude", "回答z"); err != nil {
		t.Fatal(err)
	}
	btWrite(t, filepath.Join(anc, "branches"), "anchorZ.b1-z\n")
	btWrite(t, filepath.Join(home, "current", "S3", ".topics"), "mainU\nanchorZ\n")
	btSetCurrent2(t, home, "S3", "claude", "mainU")
	// Re-point mtime: mainU has no unmerged branches; anchorZ does.
	a, out, errb = btNewApp(t, "锚点自动识别归档\n")
	if rc := a.cmdMerge([]string{"--unmerged", "--digest", "--scope", "S3"}); rc != 0 {
		t.Fatalf("anchor unmerged rc=%d out=%s err=%s", rc, out.String(), errb.String())
	}
	if !strings.Contains(out.String(), "已归档 1 个分支回 anchorZ") {
		t.Fatalf("stdout=%q", out.String())
	}
	tr, _ := os.ReadFile(filepath.Join(anc, "transcript.md"))
	if !strings.Contains(string(tr), "锚点自动识别归档") || !strings.Contains(string(tr), "[分支汇总合并]") {
		t.Fatalf("anchor transcript:\n%s", tr)
	}
	if !brFileExists(filepath.Join(zb, "merged")) {
		t.Fatalf("anchor branch not marked merged")
	}
}

func btSetCurrent2(t *testing.T, home, scope, agent, topic string) {
	t.Helper()
	cd := filepath.Join(home, "current", scope)
	btWrite(t, filepath.Join(cd, agent), topic+"\n")
	btWrite(t, filepath.Join(cd, ".last"), agent+"\n")
}

func TestMergeSingleBranchSuccessWithAsk(t *testing.T) {
	home := btSetupHome(t)
	btFakeClaude(t)
	tmp := t.TempDir()
	mainDir := btMkTopic(t, home, "main1", "claude", "s-main", tmp)
	b := "main1.b1-ok"
	bdir := btMkTopic(t, home, b, "claude", "s-b1", tmp)
	btWrite(t, filepath.Join(bdir, "parent"), "main1\n")
	btWrite(t, filepath.Join(bdir, "task"), "任务正文\n")
	if err := store.AppendTranscript(bdir, "claude", "首轮回答"); err != nil {
		t.Fatal(err)
	}
	if err := store.AppendTranscript(bdir, "claude", "最终回答"); err != nil {
		t.Fatal(err)
	}

	a, out, errb := btNewApp(t, "核对：数字无误\n")
	rc := a.cmdMerge([]string{b, "--scope", "S"})
	if btStubbed(errb) {
		return
	}
	if rc != 0 {
		t.Fatalf("single merge rc=%d out=%s err=%s", rc, out.String(), errb.String())
	}
	if !brFileExists(filepath.Join(bdir, "merged")) {
		t.Fatalf("merged marker missing")
	}
	if st := store.StateRead(bdir); st == nil || st.Status != "merged" {
		t.Fatalf("state=%+v", st)
	}
	if !strings.Contains(errb.String(), "[peer] 分支 "+b+" 已合并回 main1") {
		t.Fatalf("stderr=%q", errb.String())
	}
	tr, _ := os.ReadFile(filepath.Join(mainDir, "transcript.md"))
	ts := string(tr)
	for _, want := range []string{"[分支合并]", "任务正文", "最终回答", "核对：数字无误", "（分支完整记录：" + bdir + "/transcript.md）"} {
		if !strings.Contains(ts, want) {
			t.Fatalf("parent transcript missing %q:\n%s", want, ts)
		}
	}
	if strings.Contains(ts, "首轮回答") {
		t.Fatalf("single merge should only carry last answer:\n%s", ts)
	}
}

// ---------- drop tests ----------

func TestDropValidationAndCleanup(t *testing.T) {
	home := btSetupHome(t)
	tmp := t.TempDir()

	a, _, errb := btNewApp(t, "")
	if rc := a.cmdDrop(nil); rc != 1 || !strings.Contains(errb.String(), "drop 需要至少一个话题/分支名") {
		t.Fatalf("drop no args rc=%d stderr=%q", rc, errb.String())
	}
	a, _, errb = btNewApp(t, "")
	if rc := a.cmdDrop([]string{"--bogus"}); rc != 1 || !strings.Contains(errb.String(), "未知参数：--bogus") {
		t.Fatalf("drop unknown rc=%d stderr=%q", rc, errb.String())
	}
	a, _, errb = btNewApp(t, "")
	if rc := a.cmdDrop([]string{"ghost"}); rc != 1 || !strings.Contains(errb.String(), "话题不存在：ghost") {
		t.Fatalf("drop missing rc=%d stderr=%q", rc, errb.String())
	}

	// Plain branch with parent => closed + state + board drop post.
	mainDir := btMkTopic(t, home, "main1", "claude", "s-main", tmp)
	bdir := btMkTopic(t, home, "main1.b1-x", "claude", "s-x", tmp)
	btWrite(t, filepath.Join(bdir, "parent"), "main1\n")
	if err := store.AppendTranscript(bdir, "claude", "回答"); err != nil {
		t.Fatal(err)
	}
	btWriteLock(t, bdir, os.Getpid())
	a, _, errb = btNewApp(t, "")
	if rc := a.cmdDrop([]string{"main1.b1-x"}); rc != 1 || !strings.Contains(errb.String(), "话题 main1.b1-x 还有轮次在跑，等它结束再 drop") {
		t.Fatalf("drop running rc=%d stderr=%q", rc, errb.String())
	}
	_ = os.RemoveAll(filepath.Join(bdir, "lock"))

	a, _, errb = btNewApp(t, "")
	if rc := a.cmdDrop([]string{"main1.b1-x"}); rc != 0 {
		t.Fatalf("drop rc=%d stderr=%q", rc, errb.String())
	}
	if !brFileExists(filepath.Join(bdir, "closed")) {
		t.Fatalf("closed marker missing")
	}
	if !brFileExists(filepath.Join(bdir, "transcript.md")) {
		t.Fatalf("transcript should be kept")
	}
	if st := store.StateRead(bdir); st == nil || st.Status != "closed" || st.ClosedAt == "" {
		t.Fatalf("state=%+v", st)
	}
	if !strings.Contains(errb.String(), "[peer] 已关闭话题 main1.b1-x（完整记录保留于 "+bdir+"/transcript.md）") {
		t.Fatalf("stderr=%q", errb.String())
	}
	recs := btBoardRecords(t, mainDir)
	found := false
	for _, r := range recs {
		if r["kind"] == "drop" && r["topic"] == "main1.b1-x" && r["from"] == "tester" && r["text"] == "关闭话题 main1.b1-x" {
			found = true
		}
	}
	if !found {
		t.Fatalf("drop board record missing: %+v", recs)
	}

	// Lone topic without parent/board files: no board created.
	lone := btMkTopic(t, home, "lone", "claude", "s-lone", tmp)
	a, _, _ = btNewApp(t, "")
	if rc := a.cmdDrop([]string{"lone"}); rc != 0 {
		t.Fatalf("drop lone rc=%d", rc)
	}
	if brExists(filepath.Join(lone, "board.db")) || brExists(filepath.Join(lone, "board.jsonl")) {
		t.Fatalf("lone drop should not create board files")
	}
}

func TestDropWorktreeRefuseAndForce(t *testing.T) {
	home := btSetupHome(t)
	repo := btSetupRepo(t)
	btMkTopic(t, home, "mainW", "claude", "s-main", repo)
	b := "mainW.b1-wt"
	if _, err := gitwt.Create(store.LoadConfig(), b, repo, "HEAD"); err != nil {
		t.Fatal(err)
	}
	bdir := filepath.Join(home, "topics", b)
	btWrite(t, filepath.Join(bdir, "parent"), "mainW\n")
	if err := store.MetaWrite(bdir, "claude", "s-w", repo); err != nil {
		t.Fatal(err)
	}
	if err := store.AppendTranscript(bdir, "claude", "回答w"); err != nil {
		t.Fatal(err)
	}
	info := gitwt.ReadInfo(bdir)
	btWrite(t, filepath.Join(info.Path, "dirty.txt"), "dirty\n")

	a, _, errb := btNewApp(t, "")
	if rc := a.cmdDrop([]string{b}); rc != 1 {
		t.Fatalf("drop dirty rc=%d", rc)
	}
	if !strings.Contains(errb.String(), "分支 "+b+" 的 worktree 有未提交改动（1）或未合并提交（0）；确认丢弃请加 --force") {
		t.Fatalf("stderr=%q", errb.String())
	}
	if !brIsDir(info.Path) || brFileExists(filepath.Join(bdir, "closed")) {
		t.Fatalf("dirty drop should preserve worktree and not close")
	}

	a, _, errb = btNewApp(t, "")
	if rc := a.cmdDrop([]string{b, "--force"}); rc != 0 {
		t.Fatalf("drop force rc=%d stderr=%q", rc, errb.String())
	}
	if brExists(info.Path) {
		t.Fatalf("worktree dir should be removed")
	}
	if store.WtGet(bdir, "cleaned") == "" {
		t.Fatalf("cleaned marker missing")
	}
	if !brFileExists(filepath.Join(bdir, "closed")) || !brFileExists(filepath.Join(bdir, "transcript.md")) {
		t.Fatalf("closed/transcript missing")
	}
	if st := store.StateRead(bdir); st == nil || st.Status != "closed" || st.Worktree != "" {
		t.Fatalf("state=%+v", st)
	}
	if _, err := exec.Command("git", "-C", repo, "show-ref", "--verify", "refs/heads/"+info.Branch).CombinedOutput(); err == nil {
		t.Fatalf("branch ref should be deleted after drop --force")
	}
}

// ---------- wait tests ----------

func TestWaitBasicsAndExitCodes(t *testing.T) {
	home := btSetupHome(t)
	tmp := t.TempDir()

	// No running rounds.
	a, out, _ := btNewApp(t, "")
	if rc := a.cmdWait([]string{"--scope", "S"}); rc != 0 || out.String() != "（当前没有正在运行的轮次）\n" {
		t.Fatalf("empty wait rc=%d out=%q", rc, out.String())
	}

	// Explicit finished topic with waiting state => 0 + summary.
	d1 := btMkTopic(t, home, "t1", "claude", "s1", tmp)
	if err := store.StateWrite(d1, "waiting", 0, "", "完成摘要"); err != nil {
		t.Fatal(err)
	}
	a, out, _ = btNewApp(t, "")
	if rc := a.cmdWait([]string{"t1"}); rc != 0 {
		t.Fatalf("t1 wait rc=%d out=%q", rc, out.String())
	}
	wantOut := "[done] t1 status=waiting rc=0 turns=0\n  摘要：完成摘要\n"
	if out.String() != wantOut {
		t.Fatalf("t1 out=%q want %q", out.String(), wantOut)
	}

	// needs_you state => exit 2.
	d2 := btMkTopic(t, home, "t2", "claude", "s2", tmp)
	if err := store.StateWrite(d2, "needs_you", 2, "", "调用失败 rc=2"); err != nil {
		t.Fatal(err)
	}
	a, out, _ = btNewApp(t, "")
	if rc := a.cmdWait([]string{"t2", "--all"}); rc != 2 {
		t.Fatalf("t2 wait rc=%d want 2 out=%q", rc, out.String())
	}
	if !strings.Contains(out.String(), "[done] t2 status=needs_you rc=2 turns=0\n  摘要：调用失败 rc=2") {
		t.Fatalf("t2 out=%q", out.String())
	}

	// Lock held by live pid but state missing => working and timeout 5.
	d3 := btMkTopic(t, home, "t3", "claude", "s3", tmp)
	btWriteLock(t, d3, os.Getpid())
	a, out, errb := btNewApp(t, "")
	if rc := a.cmdWait([]string{"t3", "--all", "--timeout", "0"}); rc != 5 {
		t.Fatalf("t3 wait rc=%d want 5 out=%q", rc, out.String())
	}
	if out.String() != "[working] t3\n" {
		t.Fatalf("t3 out=%q", out.String())
	}
	if !strings.Contains(errb.String(), "peer: wait 超过 0 秒，仍有 1 个话题在运行") {
		t.Fatalf("t3 stderr=%q", errb.String())
	}

	// Dead pid lock counts as finished.
	d4 := btMkTopic(t, home, "t4", "claude", "s4", tmp)
	btWriteLock(t, d4, 999999)
	a, out, _ = btNewApp(t, "")
	if rc := a.cmdWait([]string{"t4"}); rc != 0 {
		t.Fatalf("t4 wait rc=%d out=%q", rc, out.String())
	}
	if !strings.HasPrefix(out.String(), "[done] t4 status=waiting rc=0 turns=0\n") {
		t.Fatalf("t4 out=%q", out.String())
	}

	// Malformed state.json falls back to waiting/0/no summary.
	d5 := btMkTopic(t, home, "t5", "claude", "s5", tmp)
	btWrite(t, filepath.Join(d5, "state.json"), "{bad json")
	a, out, _ = btNewApp(t, "")
	if rc := a.cmdWait([]string{"t5"}); rc != 0 {
		t.Fatalf("t5 rc=%d", rc)
	}
	if out.String() != "[done] t5 status=waiting rc=0 turns=0\n" {
		t.Fatalf("t5 out=%q", out.String())
	}
}

func TestWaitAnyAllAndPolling(t *testing.T) {
	home := btSetupHome(t)
	tmp := t.TempDir()
	dDone := btMkTopic(t, home, "done1", "claude", "sd", tmp)
	if err := store.StateWrite(dDone, "waiting", 0, "", "ok"); err != nil {
		t.Fatal(err)
	}
	dRun := btMkTopic(t, home, "run1", "claude", "sr", tmp)
	btWriteLock(t, dRun, os.Getpid())

	// --any with an already-done topic returns immediately: done + working, rc 0.
	a, out, _ := btNewApp(t, "")
	if rc := a.cmdWait([]string{"done1", "run1", "--any"}); rc != 0 {
		t.Fatalf("any rc=%d out=%q", rc, out.String())
	}
	want := "[done] done1 status=waiting rc=0 turns=0\n  摘要：ok\n[working] run1\n"
	if out.String() != want {
		t.Fatalf("any out=%q want %q", out.String(), want)
	}

	// Default mode is --any.
	a, out, _ = btNewApp(t, "")
	if rc := a.cmdWait([]string{"done1", "run1"}); rc != 0 {
		t.Fatalf("default any rc=%d", rc)
	}
	if out.String() != want {
		t.Fatalf("default out=%q want %q", out.String(), want)
	}

	// --all with timeout 0 times out after reporting done + working.
	a, out, errb := btNewApp(t, "")
	if rc := a.cmdWait([]string{"done1", "run1", "--all", "--timeout", "0"}); rc != 5 {
		t.Fatalf("all timeout rc=%d out=%q err=%q", rc, out.String(), errb.String())
	}
	if !strings.Contains(out.String(), "[done] done1") || !strings.Contains(out.String(), "[working] run1") {
		t.Fatalf("all timeout out=%q", out.String())
	}
	if !strings.Contains(errb.String(), "仍有 1 个话题在运行") {
		t.Fatalf("all timeout err=%q", errb.String())
	}

	// Polling: a goroutine clears the lock after ~150ms; --all waits and returns 0.
	dPoll := btMkTopic(t, home, "poll1", "claude", "sp", tmp)
	btWriteLock(t, dPoll, os.Getpid())
	t.Setenv("PEER_WAIT_POLL", "0.05")
	go func() {
		time.Sleep(150 * time.Millisecond)
		_ = os.RemoveAll(filepath.Join(dPoll, "lock"))
	}()
	a, out, errb = btNewApp(t, "")
	start := time.Now()
	if rc := a.cmdWait([]string{"poll1", "--all", "--timeout", "5"}); rc != 0 {
		t.Fatalf("poll rc=%d out=%q err=%q", rc, out.String(), errb.String())
	}
	if elapsed := time.Since(start); elapsed < 100*time.Millisecond {
		t.Fatalf("poll returned too early: %v", elapsed)
	}
	if !strings.HasPrefix(out.String(), "[done] poll1 status=waiting rc=0 turns=0") {
		t.Fatalf("poll out=%q", out.String())
	}
}

func TestWaitScopeProjectAndWorktreeDesc(t *testing.T) {
	home := btSetupHome(t)
	tmp := t.TempDir()

	// Scope filter via .topics.
	s1 := btMkTopic(t, home, "s1", "claude", "ss1", tmp)
	s2 := btMkTopic(t, home, "s2", "claude", "ss2", tmp)
	s3 := btMkTopic(t, home, "s3", "claude", "ss3", tmp)
	for _, d := range []string{s1, s2, s3} {
		btWriteLock(t, d, os.Getpid())
	}
	btWrite(t, filepath.Join(home, "current", "SA", ".topics"), "s1\ns2\n")
	a, out, errb := btNewApp(t, "")
	if rc := a.cmdWait([]string{"--scope", "SA", "--timeout", "0"}); rc != 5 {
		t.Fatalf("scope wait rc=%d", rc)
	}
	if out.String() != "[working] s1\n[working] s2\n" {
		t.Fatalf("scope out=%q", out.String())
	}
	if !strings.Contains(errb.String(), "仍有 2 个话题在运行") {
		t.Fatalf("scope err=%q", errb.String())
	}
	_ = os.RemoveAll(filepath.Join(s1, "lock"))
	_ = os.RemoveAll(filepath.Join(s2, "lock"))
	_ = os.RemoveAll(filepath.Join(s3, "lock"))

	// --project filter: lock/info cwd or meta cwd resolves to repo root.
	repo := btSetupRepo(t)
	other := t.TempDir()
	p1 := btMkTopic(t, home, "p1", "claude", "sp1", "")
	btWriteLock(t, p1, os.Getpid())
	btWrite(t, filepath.Join(p1, "lock", "info"), "agent=claude\ncwd="+filepath.Join(repo, ".")+"\ntimeout=30\nuses=\n")
	p2 := btMkTopic(t, home, "p2", "claude", "sp2", other)
	btWriteLock(t, p2, os.Getpid())
	btWrite(t, filepath.Join(p2, "lock", "info"), "agent=claude\ncwd="+other+"\ntimeout=30\nuses=\n")
	p3 := btMkTopic(t, home, "p3", "claude", "sp3", repo)
	btWriteLock(t, p3, os.Getpid())

	a, out, errb = btNewApp(t, "")
	if rc := a.cmdWait([]string{"--project", repo, "--timeout", "0"}); rc != 5 {
		t.Fatalf("project wait rc=%d", rc)
	}
	if out.String() != "[working] p1\n[working] p3\n" {
		t.Fatalf("project out=%q want p1+p3", out.String())
	}
	if !strings.Contains(errb.String(), "仍有 2 个话题在运行") {
		t.Fatalf("project err=%q", errb.String())
	}
	_ = os.RemoveAll(filepath.Join(p1, "lock"))
	_ = os.RemoveAll(filepath.Join(p2, "lock"))
	_ = os.RemoveAll(filepath.Join(p3, "lock"))

	// Worktree description in done line.
	repo2 := btSetupRepo(t)
	wtDir := filepath.Join(t.TempDir(), "wt")
	btGit(t, repo2, "worktree", "add", "-b", "peer/t7", wtDir, "HEAD")
	btWrite(t, filepath.Join(wtDir, "untracked.txt"), "x\n")
	t7 := btMkTopic(t, home, "t7", "claude", "s7", repo2)
	btWrite(t, filepath.Join(t7, "worktree"), "path="+wtDir+"\nbranch=peer/t7\nrepo="+repo2+"\nbase_ref=HEAD\nbase_sha=deadbeef\n")
	a, out, _ = btNewApp(t, "")
	if rc := a.cmdWait([]string{"t7"}); rc != 0 {
		t.Fatalf("t7 rc=%d", rc)
	}
	wantLine := "[done] t7 status=waiting rc=0 turns=0 branch=peer/t7 ahead=0 dirty=1\n"
	if out.String() != wantLine {
		t.Fatalf("t7 out=%q want %q", out.String(), wantLine)
	}

	// Invalid args.
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{"--timeout", "abc"}, "--timeout 必须是非负整数：abc"},
		{[]string{"--timeout"}, "--timeout 需要参数"},
		{[]string{"--interval"}, "--interval 需要参数"},
		{[]string{"--bogus"}, "未知参数：--bogus"},
		{[]string{"bad/topic"}, "话题名只能用字母、数字、点、下划线、连字符（不能是 . 或 ..）：bad/topic"},
		{[]string{"--project", filepath.Join(tmp, "nope")}, "工作目录不存在："},
	} {
		a, _, errb = btNewApp(t, "")
		if rc := a.cmdWait(tc.args); rc != 1 || !strings.Contains(errb.String(), tc.want) {
			t.Fatalf("wait %v rc=%d stderr=%q want %q", tc.args, rc, errb.String(), tc.want)
		}
	}
}

func TestForkAutoAnchorColdStartAndConcurrency(t *testing.T) {
	home := btSetupHome(t)
	btFakeClaude(t)
	repoA := btSetupRepo(t)
	repoB := btSetupRepo(t)

	// Reproduces 4 concurrent cold-start `peer fork` calls in the same scope (no prior `say` topic).
	names := []string{"core", "ai", "builder", "platform"}
	type forkResult struct {
		name   string
		rc     int
		stderr string
	}
	results := make([]forkResult, len(names))
	var wg sync.WaitGroup
	for i, tag := range names {
		wg.Add(1)
		go func(idx int, name string) {
			defer wg.Done()
			cfg := store.LoadConfig()
			var out, errb bytes.Buffer
			a := &App{
				Cfg:    cfg,
				Stdin:  strings.NewReader("并行逆向子任务 " + name),
				Stdout: &out,
				Stderr: &errb,
				LM:     store.NewLockManager(),
			}
			defer a.LM.ReleaseAll()
			rc := a.cmdFork([]string{"claude", "--scope", "S_COLD4", "--cwd", repoA, "--name", name})
			results[idx] = forkResult{name: name, rc: rc, stderr: errb.String()}
		}(i, tag)
	}
	wg.Wait()

	for _, r := range results {
		if r.rc != 0 {
			t.Fatalf("concurrent fork %s failed rc=%d stderr=%s", r.name, r.rc, r.stderr)
		}
	}

	// Exactly ONE shared fork-* anchor must exist in scope S_COLD4.
	anc := store.ReadTrim(filepath.Join(home, "current", "S_COLD4", ".anchor"))
	if !strings.HasPrefix(anc, "fork-") {
		t.Fatalf("expected fork-* anchor in .anchor, got %q", anc)
	}
	if store.ReadTrim(filepath.Join(home, "current", "S_COLD4", "claude")) != "" ||
		store.ReadTrim(filepath.Join(home, "current", "S_COLD4", ".last")) != "" {
		t.Fatalf("auto-anchor must not pollute current/<scope>/<agent> or .last")
	}
	ancDir := filepath.Join(home, "topics", anc)
	if store.MetaGet(ancDir, "session") != "anchor" {
		t.Fatalf("anchor session=%q want anchor", store.MetaGet(ancDir, "session"))
	}
	branches := store.ReadLines(filepath.Join(ancDir, "branches"))
	if len(branches) != 4 {
		t.Fatalf("expected all 4 concurrent forks attached to single anchor %s, got branches=%v", anc, branches)
	}
	for _, b := range branches {
		p := store.ReadTrim(filepath.Join(home, "topics", b, "parent"))
		if p != anc {
			t.Fatalf("branch %s parent=%q want %q", b, p, anc)
		}
	}

	// Board / root resolution finds the auto-anchor without explicit --topic.
	aBoard, _, _ := btNewApp(t, "")
	resolved, err := aBoard.resolveRootTopic("", "S_COLD4")
	if err != nil || resolved != anc {
		t.Fatalf("resolveRootTopic=(%q, %v) want %q", resolved, err, anc)
	}
	if got := bcScopeActiveMainTopic(aBoard, "S_COLD4"); got != anc {
		t.Fatalf("bcScopeActiveMainTopic=%q want %q", got, anc)
	}

	// Batch archive via merge --unmerged --digest works cleanly on the fork-* anchor.
	aMerge, outM, errM := btNewApp(t, "四路汇总结论")
	if rc := aMerge.cmdMerge([]string{"--unmerged", "--digest", "--scope", "S_COLD4"}); rc != 0 {
		t.Fatalf("merge --unmerged --digest rc=%d out=%s err=%s", rc, outM.String(), errM.String())
	}
	if !strings.Contains(outM.String(), "已归档 4 个分支回 "+anc) {
		t.Fatalf("merge stdout=%q want 4 archived to %s", outM.String(), anc)
	}

	// Forking in a DIFFERENT git repo inside the same scope creates a fresh anchor without touching repoA's anchor.
	aRepoB, _, errB := btNewApp(t, "另一仓库并行分支")
	if rc := aRepoB.cmdFork([]string{"claude", "--scope", "S_COLD4", "--cwd", repoB, "--name", "other"}); rc != 0 {
		t.Fatalf("repoB fork rc=%d err=%s", rc, errB.String())
	}
	ancB := store.ReadTrim(filepath.Join(home, "current", "S_COLD4", ".anchor"))
	if ancB == "" || ancB == anc {
		t.Fatalf("expected new anchor for repoB, got %q (same as %q)", ancB, anc)
	}
	if got := len(store.ReadLines(filepath.Join(ancDir, "branches"))); got != 4 {
		t.Fatalf("repoA anchor branches mutated: %d", got)
	}
	if got := len(store.ReadLines(filepath.Join(home, "topics", ancB, "branches"))); got != 1 {
		t.Fatalf("repoB anchor branches=%d want 1", got)
	}
}

func TestForkAvoidsCrossRepoAndStaleSuperAnchor(t *testing.T) {
	home := btSetupHome(t)
	btFakeClaude(t)
	repoA := btSetupRepo(t)
	repoB := btSetupRepo(t)

	// Case 1: active current topic in repoA must NOT be reused when forking in repoB.
	oldRoot := btMkTopic(t, home, "claude-old-a", "claude", "s-old-a", repoA)
	btSetCurrent(t, home, "S_ISO", "claude", "claude-old-a")

	aCross, _, errCross := btNewApp(t, "repoB 独立并行分支")
	if rc := aCross.cmdFork([]string{"claude", "--scope", "S_ISO", "--cwd", repoB, "--name", "b-cross"}); rc != 0 {
		t.Fatalf("cross-repo fork rc=%d err=%s", rc, errCross.String())
	}
	aCross.LM.ReleaseAll()
	if got := len(store.ReadLines(filepath.Join(oldRoot, "branches"))); got != 0 {
		t.Fatalf("cross-repo fork snowballed onto repoA root: branches=%d", got)
	}
	ancCross := store.ReadTrim(filepath.Join(home, "current", "S_ISO", ".anchor"))
	if ancCross == "" || !strings.HasPrefix(ancCross, "fork-") {
		t.Fatalf("expected fresh fork-* anchor for cross-repo fork, got %q", ancCross)
	}

	// Case 2: stale current topic (> PEER_FORK_ROOT_TTL_SEC) in SAME repo must NOT be reused.
	t.Setenv("PEER_FORK_ROOT_TTL_SEC", "60")
	staleRoot := btMkTopic(t, home, "claude-stale-a", "claude", "s-stale-a", repoA)
	if err := store.StateWrite(staleRoot, "waiting", 0, "yesterday task", "done"); err != nil {
		t.Fatal(err)
	}
	past := time.Now().Add(-3 * time.Hour)
	for _, fn := range []string{"state.json", "meta"} {
		_ = os.Chtimes(filepath.Join(staleRoot, fn), past, past)
	}
	// Freshly appending to branches must NOT keep an expired root alive forever.
	btWrite(t, filepath.Join(staleRoot, "branches"), "claude-stale-a.b0-old\n")
	btSetCurrent(t, home, "S_STALE", "claude", "claude-stale-a")

	aStale, _, errStale := btNewApp(t, "今天的新任务")
	if rc := aStale.cmdFork([]string{"claude", "--scope", "S_STALE", "--cwd", repoA, "--name", "b-fresh"}); rc != 0 {
		t.Fatalf("stale-root fork rc=%d err=%s", rc, errStale.String())
	}
	aStale.LM.ReleaseAll()
	if got := len(store.ReadLines(filepath.Join(staleRoot, "branches"))); got != 1 {
		t.Fatalf("stale root snowballed new branch despite fresh branches mtime: branches=%d", got)
	}
	ancStale := store.ReadTrim(filepath.Join(home, "current", "S_STALE", ".anchor"))
	if ancStale == "" || !strings.HasPrefix(ancStale, "fork-") {
		t.Fatalf("expected fresh fork-* anchor when current root is stale, got %q", ancStale)
	}
}

func TestNestedRecursiveBranchesAndMultiLevelMerge(t *testing.T) {
	home := btSetupHome(t)
	btFakeClaude(t)
	repo := btSetupRepo(t)

	// Depth 0: Root Architect
	btMkTopic(t, home, "arch", "claude", "s-arch", repo)
	btSetCurrent(t, home, "S_NEST", "claude", "arch")

	// Depth 1: Module Lead A
	a1, _, e1 := btNewApp(t, "负责模块 A")
	if rc := a1.cmdFork([]string{"claude", "--scope", "S_NEST", "--from", "arch", "--name", "leadA"}); rc != 0 {
		t.Fatalf("depth-1 fork rc=%d err=%s", rc, e1.String())
	}
	a1.LM.ReleaseAll()
	leadA := "arch.b1-leadA"

	// Depth 2: Lead A forks Sub-Implementer + Sub-Verifier
	a2, _, e2 := btNewApp(t, "模块 A 子实现")
	if rc := a2.cmdFork([]string{"claude", "--scope", "S_NEST", "--from", leadA, "--name", "impl"}); rc != 0 {
		t.Fatalf("depth-2 impl fork rc=%d err=%s", rc, e2.String())
	}
	a2.LM.ReleaseAll()
	a3, _, e3 := btNewApp(t, "模块 A 独立核验")
	if rc := a3.cmdFork([]string{"claude", "--scope", "S_NEST", "--from", leadA, "--name", "verify"}); rc != 0 {
		t.Fatalf("depth-2 verify fork rc=%d err=%s", rc, e3.String())
	}
	a3.LM.ReleaseAll()
	subImpl := leadA + ".b1-impl"
	subVerify := leadA + ".b2-verify"

	// Depth 3: impl forks micro-check (allowed at depth 3)
	a4, _, e4 := btNewApp(t, "微验证")
	if rc := a4.cmdFork([]string{"claude", "--scope", "S_NEST", "--from", subImpl, "--name", "micro"}); rc != 0 {
		t.Fatalf("depth-3 fork rc=%d err=%s", rc, e4.String())
	}
	a4.LM.ReleaseAll()
	micro := subImpl + ".b1-micro"

	// Depth 4: micro trying to fork must be blocked by PEER_MAX_DEPTH (default 3)
	a5, _, e5 := btNewApp(t, "超深递归")
	if rc := a5.cmdFork([]string{"claude", "--scope", "S_NEST", "--from", micro, "--name", "tooDeep"}); rc != 1 || !strings.Contains(e5.String(), "已达最大嵌套分支深度") {
		t.Fatalf("expected depth-4 rejection, rc=%d err=%s", rc, e5.String())
	}

	// Verify multi-hop RootTopicOf & TopicDepth + shared top board.db
	cfg := store.LoadConfig()
	if got := cfg.RootTopicOf(micro); got != "arch" {
		t.Fatalf("RootTopicOf(%s)=%q want arch", micro, got)
	}
	if got := cfg.TopicDepth(micro); got != 3 {
		t.Fatalf("TopicDepth(%s)=%d want 3", micro, got)
	}
	if !btLinesContain(t, filepath.Join(home, "topics", leadA, "branches"), subImpl) ||
		!btLinesContain(t, filepath.Join(home, "topics", leadA, "branches"), subVerify) {
		t.Fatalf("leadA branches missing nested children")
	}

	// Mid-level merge: merge --unmerged --from leadA merges subImpl + subVerify cleanly back into leadA!
	aMerge, outM, errM := btNewApp(t, "模块 A 汇总")
	if rc := aMerge.cmdMerge([]string{"--unmerged", "--from", leadA, "--no-ask", "--scope", "S_NEST"}); rc != 0 {
		t.Fatalf("mid-level merge rc=%d out=%s err=%s", rc, outM.String(), errM.String())
	}
	if !brFileExists(filepath.Join(home, "topics", subImpl, "merged")) ||
		!brFileExists(filepath.Join(home, "topics", subVerify, "merged")) {
		t.Fatalf("expected depth-2 children marked merged after mid-level merge")
	}
}

func btLinesContain(t *testing.T, path, want string) bool {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	for _, ln := range strings.Split(string(b), "\n") {
		if ln == want {
			return true
		}
	}
	return false
}

func TestConcurrentNamedForksAssignDistinctIndices(t *testing.T) {
	home := btSetupHome(t)
	btFakeClaude(t)
	cwd := t.TempDir()
	btMkTopic(t, home, "rootc", "claude", "s-root", cwd)
	btSetCurrent(t, home, "S_CONC", "claude", "rootc")

	tags := []string{"alpha", "beta", "gamma"}
	var wg sync.WaitGroup
	errs := make([]string, len(tags))
	rcs := make([]int, len(tags))
	start := make(chan struct{})
	for i, tag := range tags {
		wg.Add(1)
		go func(idx int, name string) {
			defer wg.Done()
			<-start
			a, _, errb := btNewApp(t, "并发分支任务 "+name+"\n")
			rcs[idx] = a.cmdFork([]string{"--from", "rootc", "--scope", "S_CONC", "--name", name, "--readonly"})
			errs[idx] = errb.String()
		}(i, tag)
	}
	close(start)
	wg.Wait()

	for i, rc := range rcs {
		if rc != 0 && !strings.Contains(errs[i], "stub") {
			t.Fatalf("fork %s rc=%d err=%s", tags[i], rc, errs[i])
		}
	}
	entries, err := os.ReadDir(filepath.Join(home, "topics"))
	if err != nil {
		t.Fatal(err)
	}
	seenIdx := map[string]bool{}
	for _, e := range entries {
		name := e.Name()
		if !strings.HasPrefix(name, "rootc.b") {
			continue
		}
		rest := strings.TrimPrefix(name, "rootc.b")
		num, _, _ := strings.Cut(rest, "-")
		if seenIdx[num] {
			t.Fatalf("duplicate branch index .b%s among entries: %v", num, entries)
		}
		seenIdx[num] = true
	}
	for _, want := range []string{"1", "2", "3"} {
		if !seenIdx[want] {
			t.Fatalf("missing expected branch index .b%s; got indices=%v", want, seenIdx)
		}
	}
}

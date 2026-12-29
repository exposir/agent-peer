package cmd

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"

	"github.com/exposir/agent-peer/internal/board"
	"github.com/exposir/agent-peer/internal/store"
)

type coreTestEnv struct {
	t     *testing.T
	root  string
	home  string
	bin   string
	work  string
	calls string
}

func newCoreTestEnv(t *testing.T) *coreTestEnv {
	t.Helper()
	root := t.TempDir()
	home := filepath.Join(root, "home")
	bin := filepath.Join(root, "bin")
	work := filepath.Join(root, "work")
	for _, d := range []string{home, bin, work} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	calls := filepath.Join(root, "calls.log")
	if err := os.WriteFile(calls, nil, 0o644); err != nil {
		t.Fatal(err)
	}

	scripts := map[string]string{
		"qodercli": `#!/bin/sh
echo "qodercli $*" >> "$CALLS"
sleep "${FAKE_SLEEP:-0}"
case "${FAKE_MODE:-ok}" in
  quota) echo "Error: model quota exhausted, refreshes in 2h" >&2; exit 1 ;;
  fail) echo "boom" >&2; exit 1 ;;
esac
echo "qoder 回答：$2"
`,
		"pi": `#!/bin/sh
echo "pi $*" >> "$CALLS"
sleep "${FAKE_SLEEP:-0}"
case "${FAKE_MODE:-ok}" in
  quota) echo '{"type":"error","message":"Error: model quota exhausted"}'; exit 1 ;;
  fail) echo '{"type":"error","message":"boom"}'; exit 1 ;;
esac
sid=""; prev=""
for a in "$@"; do
  [ "$prev" = "--session-id" ] && sid="$a"
  [ "$prev" = "--session" ] && sid="$a"
  prev="$a"
done
[ -n "$sid" ] || sid="pi-test-session-1"
[ -d "${PI_SESSION_DIR:-}" ] && : > "$PI_SESSION_DIR/2026-01-01T00-00-00-000Z_$sid.jsonl"
printf '{"type":"session","id":"%s"}\n' "$sid"
printf '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"pi 回答：%s"}]}}\n' "${@: -1}"
`,
		"claude": `#!/bin/sh
echo "claude $*" >> "$CALLS"
sleep "${FAKE_SLEEP:-0}"
msg="${@: -1}"; sid=""; prev=""
for a in "$@"; do
  [ "$prev" = "--resume" ] && sid="$a"
  prev="$a"
done
[ -n "$sid" ] || sid="claude-test-session-1"
case "${FAKE_MODE:-ok}" in
  fail) echo "boom" >&2; exit 1 ;;
  quota) echo "Error: usage limit reached, resets in 2h" >&2; exit 1 ;;
esac
printf '{"type":"result","session_id":"%s","is_error":false,"result":"claude 回答：%s"}\n' "$sid" "$msg"
`,
	}
	for name, body := range scripts {
		if err := os.WriteFile(filepath.Join(bin, name), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	t.Setenv("PEER_HOME", home)
	t.Setenv("PEER_SCOPE", "")
	t.Setenv("PEER_FROM", "claude")
	t.Setenv("PEER_TIMEOUT", "30")
	t.Setenv("PEER_WAIT", "3600")
	t.Setenv("PEER_WAIT_STEP", "1")
	t.Setenv("PEER_ROOT_TOPIC", "")
	t.Setenv("PEER_TOPIC", "")
	t.Setenv("PEER_READONLY", "")
	t.Setenv("PEER_OFFLINE", "")
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	t.Setenv("CALLS", calls)
	piSessions := filepath.Join(root, "pi_sessions")
	if err := os.MkdirAll(piSessions, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PI_SESSION_DIR", piSessions)
	t.Setenv("FAKE_MODE", "ok")
	t.Setenv("FAKE_SLEEP", "0")
	for _, k := range []string{"PEER_CLAUDE_MODEL", "PEER_CODEX_MODEL", "PEER_PI_MODEL", "PEER_QODER_MODEL", "PEER_OPENCODE_MODEL", "PEER_DST_MODEL"} {
		t.Setenv(k, "")
	}
	t.Chdir(work)

	return &coreTestEnv{t: t, root: root, home: home, bin: bin, work: work, calls: calls}
}

func (e *coreTestEnv) app(stdin string) (*App, *bytes.Buffer, *bytes.Buffer) {
	out, errb := &bytes.Buffer{}, &bytes.Buffer{}
	return &App{
		Cfg:    store.LoadConfig(),
		Stdin:  strings.NewReader(stdin),
		Stdout: out,
		Stderr: errb,
		LM:     store.NewLockManager(),
	}, out, errb
}

func (e *coreTestEnv) run(args []string, stdin string) (int, string, string) {
	e.t.Helper()
	a, out, errb := e.app(stdin)
	rc := a.Dispatch(args)
	return rc, out.String(), errb.String()
}

func (e *coreTestEnv) topicDir(topic string) string {
	return filepath.Join(e.home, "topics", topic)
}

func (e *coreTestEnv) callsText() string {
	b, _ := os.ReadFile(e.calls)
	return string(b)
}

func coreReadState(t *testing.T, dir string) store.TopicState {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, "state.json"))
	if err != nil {
		t.Fatalf("read state.json: %v", err)
	}
	var st store.TopicState
	if err := json.Unmarshal(b, &st); err != nil {
		t.Fatalf("parse state.json: %v", err)
	}
	return st
}

func TestSayNewAskLifecycle(t *testing.T) {
	e := newCoreTestEnv(t)

	// new：建话题、写 current/.last/.topics、transcript、raw、state
	rc, out, errS := e.run([]string{"new", "qoder", "--scope", "S1"}, "第一问")
	if rc != 0 || strings.TrimSpace(out) != "qoder 回答：第一问" {
		t.Fatalf("new failed rc=%d out=%q err=%q", rc, out, errS)
	}
	if !strings.Contains(errS, "新话题") {
		t.Fatalf("expected 新话题 notice, got %q", errS)
	}
	t1 := coreReadTrimNL(filepath.Join(e.home, "current", "S1", "qoder"))
	if t1 == "" {
		t.Fatal("current/S1/qoder not written")
	}
	if last := coreReadTrimNL(filepath.Join(e.home, "current", "S1", ".last")); last != "qoder" {
		t.Fatalf(".last = %q", last)
	}
	dir1 := e.topicDir(t1)
	if got := store.MetaGet(dir1, "agent"); got != "qoder" {
		t.Fatalf("meta agent = %q", got)
	}
	sess1 := store.MetaGet(dir1, "session")
	if sess1 == "" {
		t.Fatal("meta session empty")
	}
	if got := store.MetaGet(dir1, "cwd"); got != e.work {
		t.Fatalf("meta cwd = %q, want %q", got, e.work)
	}
	tr, _ := os.ReadFile(filepath.Join(dir1, "transcript.md"))
	if !strings.Contains(string(tr), "claude → qoder") || !strings.Contains(string(tr), "> 第一问") {
		t.Fatalf("transcript missing question: %q", string(tr))
	}
	if !coreFileExists(filepath.Join(dir1, "raw", "001-qoder.log")) {
		t.Fatal("raw/001-qoder.log missing")
	}
	st := coreReadState(t, dir1)
	if st.Status != "waiting" || st.LastRC != 0 || st.Turns != 1 {
		t.Fatalf("state = %+v", st)
	}

	// say：同作用域同 agent 接着同一话题
	rc, out, errS = e.run([]string{"say", "qoder", "--scope", "S1"}, "第二问")
	if rc != 0 || strings.TrimSpace(out) != "qoder 回答：第二问" {
		t.Fatalf("say failed rc=%d out=%q err=%q", rc, out, errS)
	}
	if got := coreReadTrimNL(filepath.Join(e.home, "current", "S1", "qoder")); got != t1 {
		t.Fatalf("say changed current topic: %q vs %q", got, t1)
	}
	if !coreFileExists(filepath.Join(dir1, "raw", "002-qoder.log")) {
		t.Fatal("raw/002-qoder.log missing")
	}
	if !strings.Contains(e.callsText(), "-r "+sess1) {
		t.Fatalf("second turn did not resume session %s: %s", sess1, e.callsText())
	}

	// new：换新话题，say 接着新话题
	rc, _, errS = e.run([]string{"new", "qoder", "--scope", "S1"}, "换话题")
	if rc != 0 {
		t.Fatalf("second new failed rc=%d err=%q", rc, errS)
	}
	t2 := coreReadTrimNL(filepath.Join(e.home, "current", "S1", "qoder"))
	if t2 == "" || t2 == t1 {
		t.Fatalf("new did not allocate new topic: %q (old %q)", t2, t1)
	}
	rc, _, _ = e.run([]string{"say", "qoder", "--scope", "S1"}, "新话题第二问")
	if rc != 0 {
		t.Fatalf("say after new rc=%d", rc)
	}
	if !coreFileExists(filepath.Join(e.topicDir(t2), "raw", "002-qoder.log")) {
		t.Fatal("say after new did not land in new topic")
	}

	// 默认作用域：PEER_SCOPE="" -> default；省略 agent 按顺序取 claude
	rc, out, errS = e.run([]string{"say"}, "默认作用域")
	if rc != 0 || strings.TrimSpace(out) != "claude 回答：默认作用域" {
		t.Fatalf("default say rc=%d out=%q err=%q", rc, out, errS)
	}
	if !strings.Contains(errS, "按优先顺序用 claude") {
		t.Fatalf("missing default agent notice: %q", errS)
	}
	if got := coreReadTrimNL(filepath.Join(e.home, "current", "default", "claude")); got == "" {
		t.Fatal("default scope current/claude not written")
	}

	// board：有 parent 的话题成功后自动写主话题共享看板
	parentFile := filepath.Join(dir1, "parent")
	if err := os.WriteFile(parentFile, []byte(t1+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	rc, _, _ = e.run([]string{"ask", t1}, "带看板的一轮")
	if rc != 0 {
		t.Fatalf("ask with parent rc=%d", rc)
	}
	res, err := board.Read(dir1, board.ReadOpts{})
	if err != nil {
		t.Fatalf("board.Read: %v", err)
	}
	foundDone := false
	for _, p := range res.Entries {
		if p.Kind == "done" && p.Author == t1+"(qoder)" {
			foundDone = true
		}
	}
	if !foundDone {
		t.Fatalf("board missing done post: %+v", res.Entries)
	}
}

func TestAdoptAttachShowCurrentList(t *testing.T) {
	e := newCoreTestEnv(t)

	// adopt
	rc, out, errS := e.run([]string{"adopt", "t4", "--agent", "qoder", "--session", "sess-adopt", "--cwd", e.work}, "")
	if rc != 0 || !strings.Contains(out, "已登记：t4 → qoder sess-adopt") {
		t.Fatalf("adopt rc=%d out=%q err=%q", rc, out, errS)
	}
	dir := e.topicDir("t4")
	if store.MetaGet(dir, "session") != "sess-adopt" || store.MetaGet(dir, "agent") != "qoder" {
		t.Fatalf("adopt meta wrong: agent=%q session=%q", store.MetaGet(dir, "agent"), store.MetaGet(dir, "session"))
	}
	if st := coreReadState(t, dir); st.Status != "waiting" || st.LastRC != 0 {
		t.Fatalf("adopt state = %+v", st)
	}
	rc, _, errS = e.run([]string{"adopt", "t4", "--agent", "qoder", "--session", "x"}, "")
	if rc != 1 || !strings.Contains(errS, "已存在") {
		t.Fatalf("duplicate adopt rc=%d err=%q", rc, errS)
	}

	// adopt 后 ask 不传 --agent 直接续聊登记的会话
	rc, out, errS = e.run([]string{"ask", "t4"}, "接着聊")
	if rc != 0 || strings.TrimSpace(out) != "qoder 回答：接着聊" {
		t.Fatalf("ask adopted rc=%d out=%q err=%q", rc, out, errS)
	}
	if !strings.Contains(e.callsText(), "-r sess-adopt") {
		t.Fatalf("ask did not use adopted session: %s", e.callsText())
	}

	// attach
	rc, _, errS = e.run([]string{"attach", "t4", "--scope", "SATT"}, "")
	if rc != 0 || !strings.Contains(errS, "已接回话题 t4") {
		t.Fatalf("attach rc=%d err=%q", rc, errS)
	}
	if got := coreReadTrimNL(filepath.Join(e.home, "current", "SATT", "qoder")); got != "t4" {
		t.Fatalf("attach current qoder = %q", got)
	}
	if got := coreReadTrimNL(filepath.Join(e.home, "current", "SATT", ".last")); got != "qoder" {
		t.Fatalf("attach .last = %q", got)
	}
	// 重复 attach 不重复登记
	rc, _, _ = e.run([]string{"attach", "t4", "--scope", "SATT"}, "")
	if rc != 0 {
		t.Fatalf("second attach rc=%d", rc)
	}
	topicsFile, _ := os.ReadFile(filepath.Join(e.home, "current", "SATT", ".topics"))
	if strings.Count(string(topicsFile), "t4\n") != 1 {
		t.Fatalf(".topics duplicated: %q", string(topicsFile))
	}
	// attach 不存在/非法话题不建指针目录
	rc, _, _ = e.run([]string{"attach", "no-such-topic", "--scope", "SNO"}, "")
	if rc != 1 || coreDirExists(filepath.Join(e.home, "current", "SNO")) {
		t.Fatalf("attach missing topic rc=%d dirExists=%v", rc, coreDirExists(filepath.Join(e.home, "current", "SNO")))
	}
	for _, bad := range []string{"../evil", "..", "a b"} {
		rc, _, _ = e.run([]string{"attach", bad, "--scope", "SBAD"}, "")
		if rc != 1 || coreDirExists(filepath.Join(e.home, "current", "SBAD")) {
			t.Fatalf("attach bad topic %q rc=%d", bad, rc)
		}
	}
	// anchor 不能 attach
	anchorDir := e.topicDir("tanchor")
	if err := store.MetaWrite(anchorDir, "qoder", "anchor", e.work); err != nil {
		t.Fatal(err)
	}
	rc, _, errS = e.run([]string{"attach", "tanchor", "--scope", "SANCH"}, "")
	if rc != 1 || !strings.Contains(errS, "聚合锚点") {
		t.Fatalf("attach anchor rc=%d err=%q", rc, errS)
	}

	// current
	rc, out, _ = e.run([]string{"current", "--scope", "SATT"}, "")
	if rc != 0 || !strings.Contains(out, "qoder") || !strings.Contains(out, "t4") || !strings.Contains(out, "最近使用：qoder") {
		t.Fatalf("current rc=%d out=%q", rc, out)
	}
	rc, out, _ = e.run([]string{"current", "--scope", "EMPTY"}, "")
	if rc != 0 || !strings.Contains(out, "（作用域 EMPTY 没有当前话题）") {
		t.Fatalf("current empty rc=%d out=%q", rc, out)
	}
	for _, args := range [][]string{{"current", "--scope"}, {"current", "--bogus"}} {
		rc, _, _ = e.run(args, "")
		if rc != 1 {
			t.Fatalf("%v rc=%d, want 1", args, rc)
		}
	}

	// show：话题名、agent 当前话题、最近 agent、--tail
	rc, out, _ = e.run([]string{"show", "t4"}, "")
	wantHdr := fmt.Sprintf("# t4（qoder sess-adopt，cwd=%s）", e.work)
	if rc != 0 || !strings.HasPrefix(out, wantHdr) || !strings.Contains(out, "qoder 回答：接着聊") {
		t.Fatalf("show t4 rc=%d out=%q wantHdr=%q", rc, out, wantHdr)
	}
	rc, out, _ = e.run([]string{"show", "qoder", "--scope", "SATT"}, "")
	if rc != 0 || !strings.HasPrefix(out, wantHdr) {
		t.Fatalf("show qoder rc=%d out=%q", rc, out)
	}
	rc, out, _ = e.run([]string{"show", "--scope", "SATT", "--tail", "1"}, "")
	if rc != 0 || !strings.HasPrefix(out, wantHdr) {
		t.Fatalf("show default rc=%d out=%q", rc, out)
	}
	lines := strings.Split(strings.TrimRight(out, "\n"), "\n")
	if len(lines) != 2 || lines[1] != "> qoder 回答：接着聊" {
		t.Fatalf("show --tail 1 lines = %q", lines)
	}
	rc, _, errS = e.run([]string{"show", "pi", "--scope", "SATT"}, "")
	if rc != 1 || !strings.Contains(errS, "没有当前话题") {
		t.Fatalf("show missing current rc=%d err=%q", rc, errS)
	}
	rc, _, errS = e.run([]string{"show", "no-such-topic", "--scope", "SATT"}, "")
	if rc != 1 || !strings.Contains(errS, "没有话题") {
		t.Fatalf("show missing topic rc=%d err=%q", rc, errS)
	}
	// 话题名与 agent 名撞名时优先当话题
	rc, _, errS = e.run([]string{"ask", "qoder", "--agent", "qoder"}, "同名话题")
	if rc != 0 {
		t.Fatalf("ask topic named qoder rc=%d err=%q", rc, errS)
	}
	rc, out, _ = e.run([]string{"show", "qoder", "--scope", "SATT"}, "")
	if rc != 0 || !strings.HasPrefix(out, "# qoder（qoder ") {
		t.Fatalf("show topic named qoder rc=%d out=%q", rc, out)
	}

	// list
	rc, out, _ = e.run([]string{"list"}, "")
	if rc != 0 || !strings.Contains(out, "t4") || !strings.Contains(out, "qoder") || !strings.Contains(out, "轮次=") {
		t.Fatalf("list rc=%d out=%q", rc, out)
	}
	// 空目录提示
	emptyHome := t.TempDir()
	t.Setenv("PEER_HOME", emptyHome)
	rc, out, _ = e.run([]string{"list"}, "")
	if rc != 0 || !strings.Contains(out, "（暂无话题）") {
		t.Fatalf("empty list rc=%d out=%q", rc, out)
	}
}

func TestAskValidationAndErrors(t *testing.T) {
	e := newCoreTestEnv(t)

	checkExit := func(args []string, stdin string, want int, wantErrSub string) {
		t.Helper()
		rc, _, errS := e.run(args, stdin)
		if rc != want {
			t.Fatalf("%v rc=%d want %d err=%q", args, rc, want, errS)
		}
		if wantErrSub != "" && !strings.Contains(errS, wantErrSub) {
			t.Fatalf("%v stderr=%q missing %q", args, errS, wantErrSub)
		}
	}

	checkExit([]string{"ask"}, "x", 1, "ask 需要话题名")
	checkExit([]string{"ask", "a b", "--agent", "qoder"}, "x", 1, "话题名只能用")
	checkExit([]string{"ask", "t1", "--agent", "nobody"}, "x", 1, "不支持的 agent")
	checkExit([]string{"ask", "t1", "--bogus"}, "x", 1, "未知参数：--bogus")
	checkExit([]string{"ask", "t1", "--cwd"}, "", 1, "--cwd 需要参数")
	checkExit([]string{"ask", "t1", "--agent", "qoder"}, "   \n", 1, "消息为空")
	checkExit([]string{"ask", "t1", "--agent", "qoder", "--uses", "Phone!"}, "x", 1, "--uses")
	checkExit([]string{"ask", "t1", "--agent", "qoder", "--scope", "bad scope"}, "x", 1, "作用域只能用")

	// 新话题缺 --agent 不留话题目录
	checkExit([]string{"ask", "tnone"}, "hello", 1, "新话题需要 --agent")
	if coreDirExists(e.topicDir("tnone")) {
		t.Fatal("failed ask left topic dir")
	}
	// 新话题 --cwd 不存在不留空目录
	checkExit([]string{"ask", "t10", "--agent", "qoder", "--cwd", filepath.Join(e.root, "nope")}, "x", 1, "工作目录不存在")
	if coreDirExists(e.topicDir("t10")) {
		t.Fatal("failed --cwd ask left topic dir")
	}
	// 没装 CLI 时不留话题目录
	emptyBin := t.TempDir()
	oldPath := os.Getenv("PATH")
	t.Setenv("PATH", emptyBin+":/usr/bin:/bin")
	checkExit([]string{"ask", "t21", "--agent", "qoder"}, "x", 1, "没装")
	if coreDirExists(e.topicDir("t21")) {
		t.Fatal("missing CLI left topic dir")
	}
	t.Setenv("PATH", oldPath)

	// say/new 参数校验与指针保护
	rc, _, _ := e.run([]string{"say", "qoder", "--scope", "S7"}, "先聊")
	if rc != 0 {
		t.Fatalf("initial say rc=%d", rc)
	}
	c7 := coreReadTrimNL(filepath.Join(e.home, "current", "S7", "qoder"))
	checkExit([]string{"new", "qoder", "--scope", "S7", "--cwd", filepath.Join(e.root, "nope")}, "换话题", 1, "工作目录不存在")
	if got := coreReadTrimNL(filepath.Join(e.home, "current", "S7", "qoder")); got != c7 {
		t.Fatalf("failed new changed current: %q vs %q", got, c7)
	}
	checkExit([]string{"new", "qoder", "--scope", "S7"}, "   ", 1, "消息为空")
	if got := coreReadTrimNL(filepath.Join(e.home, "current", "S7", "qoder")); got != c7 {
		t.Fatalf("empty new changed current: %q vs %q", got, c7)
	}
	checkExit([]string{"say", "pi", "--scope", "S7"}, "", 1, "消息为空")
	if got := coreReadTrimNL(filepath.Join(e.home, "current", "S7", ".last")); got != "qoder" {
		t.Fatalf("failed say changed .last: %q", got)
	}
	if coreFileExists(filepath.Join(e.home, "current", "S7", "pi")) {
		t.Fatal("failed say created pi pointer")
	}
	checkExit([]string{"say", "--scope"}, "x", 1, "--scope 需要参数")
	checkExit([]string{"say", "qoder", "--scope", "bad scope"}, "x", 1, "作用域只能用")
	for _, bad := range []string{".", ".."} {
		checkExit([]string{"say", "--scope", bad}, "x", 1, "作用域只能用")
	}
	checkExit([]string{"say", "nobody", "--scope", "S7"}, "x", 1, "不支持的 agent")
	checkExit([]string{"adopt", "t9", "--agent"}, "", 1, "--agent 需要参数")
	checkExit([]string{"adopt", "t9"}, "", 1, "adopt 需要 --agent 和 --session")

	// 话题绑定 agent 不能换
	rc, _, _ = e.run([]string{"ask", "t1", "--agent", "qoder"}, "第一问")
	if rc != 0 {
		t.Fatalf("ask t1 rc=%d", rc)
	}
	checkExit([]string{"ask", "t1", "--agent", "pi"}, "x", 1, "已绑定 qoder")

	// spawn 聚合锚点不能 ask
	anchor := e.topicDir("tanch")
	if err := store.MetaWrite(anchor, "qoder", "anchor", e.work); err != nil {
		t.Fatal(err)
	}
	checkExit([]string{"ask", "tanch"}, "x", 1, "聚合锚点")

	// --scope 登记 .topics；不带 --scope 不登记
	rc, _, _ = e.run([]string{"ask", "tscoped", "--agent", "qoder", "--scope", "SC"}, "有 scope")
	if rc != 0 {
		t.Fatalf("ask scoped rc=%d", rc)
	}
	tf, _ := os.ReadFile(filepath.Join(e.home, "current", "SC", ".topics"))
	if !strings.Contains(string(tf), "tscoped\n") {
		t.Fatalf(".topics missing tscoped: %q", string(tf))
	}
	rc, _, _ = e.run([]string{"ask", "tfree", "--agent", "qoder"}, "无 scope")
	if rc != 0 {
		t.Fatalf("ask free rc=%d", rc)
	}
	tf, _ = os.ReadFile(filepath.Join(e.home, "current", "SC", ".topics"))
	if strings.Contains(string(tf), "tfree") {
		t.Fatalf("unscoped ask registered into .topics: %q", string(tf))
	}

	// 普通失败退出 2，写 needs_you 与已拿到回答路径
	t.Setenv("FAKE_MODE", "fail")
	rc, _, errS := e.run([]string{"ask", "t1"}, "普通失败")
	t.Setenv("FAKE_MODE", "ok")
	if rc != 2 || !strings.Contains(errS, "调用失败（rc=1）") || !strings.Contains(errS, "已拿到的回答") {
		t.Fatalf("fail ask rc=%d err=%q", rc, errS)
	}
	st := coreReadState(t, e.topicDir("t1"))
	if st.Status != "needs_you" || st.LastRC != 1 {
		t.Fatalf("fail state = %+v", st)
	}
	tr, _ := os.ReadFile(filepath.Join(e.topicDir("t1"), "transcript.md"))
	if !strings.Contains(string(tr), "已拿到的回答") {
		t.Fatalf("fail transcript missing answer path: %q", string(tr))
	}
}

func TestAskLockLimitsAndTimeout(t *testing.T) {
	e := newCoreTestEnv(t)

	// 锁冲突：退出 3，不调用 agent、不落轮次
	sleeper := exec.Command("sleep", "30")
	if err := sleeper.Start(); err != nil {
		t.Fatal(err)
	}
	lockDir := filepath.Join(e.topicDir("tlock"), "lock")
	if err := os.MkdirAll(lockDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(lockDir, "pid"), []byte(fmt.Sprintf("%d\n", sleeper.Process.Pid)), 0o644); err != nil {
		t.Fatal(err)
	}
	rc, _, errS := e.run([]string{"ask", "tlock", "--agent", "qoder"}, "抢跑")
	if rc != 3 || !strings.Contains(errS, "上一轮还没结束") {
		t.Fatalf("lock conflict rc=%d err=%q", rc, errS)
	}
	if strings.Contains(e.callsText(), "抢跑") {
		t.Fatal("lock conflict invoked agent")
	}
	if coreFileExists(filepath.Join(e.topicDir("tlock"), "raw", "001-qoder.log")) {
		t.Fatal("lock conflict wrote raw log")
	}
	_ = sleeper.Process.Kill()
	_ = sleeper.Wait()
	// 死锁可接管
	rc, out, errS := e.run([]string{"ask", "tlock", "--agent", "qoder"}, "接管后")
	if rc != 0 || strings.TrimSpace(out) != "qoder 回答：接管后" {
		t.Fatalf("stale lock takeover rc=%d out=%q err=%q", rc, out, errS)
	}
	if coreDirExists(lockDir) {
		t.Fatal("lock not released after takeover run")
	}

	// 额度/限流：退出 4，保留会话
	rc, _, errS = e.run([]string{"ask", "tq", "--agent", "pi"}, "首轮正常")
	if rc != 0 {
		t.Fatalf("pi first rc=%d err=%q", rc, errS)
	}
	piSess := store.MetaGet(e.topicDir("tq"), "session")
	if piSess == "" {
		t.Fatal("pi session empty")
	}
	t.Setenv("FAKE_MODE", "quota")
	rc, _, errS = e.run([]string{"ask", "tq"}, "限流")
	t.Setenv("FAKE_MODE", "ok")
	if rc != 4 || !strings.Contains(errS, "额度或限流") || !strings.Contains(errS, "quota exhausted") {
		t.Fatalf("quota rc=%d err=%q", rc, errS)
	}
	if !strings.Contains(errS, "会话 "+piSess+" 已保留，恢复后用同一话题重发") {
		t.Fatalf("quota stderr missing session preserve hint: %q", errS)
	}
	if got := store.MetaGet(e.topicDir("tq"), "session"); got != piSess {
		t.Fatalf("quota changed session: %q vs %q", got, piSess)
	}
	st := coreReadState(t, e.topicDir("tq"))
	if st.Status != "needs_you" || st.LastRC != 4 {
		t.Fatalf("quota state = %+v", st)
	}
	tr, _ := os.ReadFile(filepath.Join(e.topicDir("tq"), "transcript.md"))
	if !strings.Contains(string(tr), "额度/限流") {
		t.Fatalf("quota transcript missing marker: %q", string(tr))
	}
	// 恢复后同话题重发成功
	rc, out, errS = e.run([]string{"ask", "tq"}, "恢复后")
	if rc != 0 || strings.TrimSpace(out) != "pi 回答：恢复后" {
		t.Fatalf("recover after quota rc=%d out=%q err=%q", rc, out, errS)
	}

	// 首轮额度拿不到会话号：退出 4 且不写 meta
	t.Setenv("FAKE_MODE", "quota")
	rc, _, errS = e.run([]string{"ask", "tq0", "--agent", "pi"}, "首轮限流")
	t.Setenv("FAKE_MODE", "ok")
	if rc != 4 || !strings.Contains(errS, "首轮没建成会话，恢复后用同一话题重发（仍需 --agent）") {
		t.Fatalf("first-turn quota rc=%d err=%q", rc, errS)
	}
	if coreFileExists(filepath.Join(e.topicDir("tq0"), "meta")) {
		t.Fatal("first-turn quota wrote meta")
	}

	// 超时：退出 5，提示不要从头重发，锁释放，state needs_you 5
	t.Setenv("PEER_TIMEOUT", "1")
	t.Setenv("FAKE_SLEEP", "5")
	rc, _, errS = e.run([]string{"ask", "tto", "--agent", "qoder"}, "慢任务")
	t.Setenv("FAKE_SLEEP", "0")
	t.Setenv("PEER_TIMEOUT", "30")
	if rc != 5 || !strings.Contains(errS, "超过 1 秒被中断") || !strings.Contains(errS, "不要从头重发") {
		t.Fatalf("timeout rc=%d err=%q", rc, errS)
	}
	if coreDirExists(filepath.Join(e.topicDir("tto"), "lock")) {
		t.Fatal("timeout did not release lock")
	}
	st = coreReadState(t, e.topicDir("tto"))
	if st.Status != "needs_you" || st.LastRC != 5 {
		t.Fatalf("timeout state = %+v", st)
	}
	tr, _ = os.ReadFile(filepath.Join(e.topicDir("tto"), "transcript.md"))
	if !strings.Contains(string(tr), "超时中断") {
		t.Fatalf("timeout transcript missing marker: %q", string(tr))
	}
}

func TestModelSlugAndNewTopicName(t *testing.T) {
	e := newCoreTestEnv(t)

	// 配置文件 qoder_model 进话题名
	if err := os.WriteFile(filepath.Join(e.home, "config"), []byte("qoder_model=conf-qoder\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	rc, _, errS := e.run([]string{"new", "qoder", "--scope", "SM1"}, "配置模型")
	if rc != 0 {
		t.Fatalf("new config model rc=%d err=%q", rc, errS)
	}
	t1 := coreReadTrimNL(filepath.Join(e.home, "current", "SM1", "qoder"))
	if !regexp.MustCompile(`^qoder-conf-qoder-\d{8}-\d{6}(-\d+)?$`).MatchString(t1) {
		t.Fatalf("topic name with config model = %q", t1)
	}
	_ = os.Remove(filepath.Join(e.home, "config"))

	// --model 手动覆盖
	rc, _, errS = e.run([]string{"new", "qoder", "--scope", "SM2", "--model", "foo/bar"}, "手动模型")
	if rc != 0 {
		t.Fatalf("new manual model rc=%d err=%q", rc, errS)
	}
	t2 := coreReadTrimNL(filepath.Join(e.home, "current", "SM2", "qoder"))
	if !regexp.MustCompile(`^qoder-foo-bar-\d{8}-\d{6}(-\d+)?$`).MatchString(t2) {
		t.Fatalf("topic name with manual model = %q", t2)
	}

	// 各 agent 自己的设置文件
	home := t.TempDir()
	t.Setenv("HOME", home)
	if err := os.MkdirAll(filepath.Join(home, ".qoder"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(home, ".qoder", "settings.json"), []byte(`{"model":{"name":"dfmodel"}}`), 0o644)
	cfg := store.LoadConfig()
	if got := coreModelSlug(cfg, "qoder", ""); got != "dfmodel" {
		t.Fatalf("qoder settings slug = %q", got)
	}

	xdg := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", xdg)
	_ = os.MkdirAll(filepath.Join(xdg, "opencode"), 0o755)
	_ = os.WriteFile(filepath.Join(xdg, "opencode", "opencode.json"), []byte(`{"model":"opencode/Deep-Seek#max"}`), 0o644)
	if got := coreModelSlug(cfg, "opencode", ""); got != "deep-seek-max" {
		t.Fatalf("opencode settings slug = %q", got)
	}

	piDir := t.TempDir()
	_ = os.MkdirAll(filepath.Join(home, ".pi", "agent"), 0o755)
	_ = os.WriteFile(filepath.Join(home, ".pi", "agent", "settings.json"), []byte(`{"defaultModel":"provider/pi-model"}`), 0o644)
	if got := coreModelSlug(cfg, "pi", ""); got != "pi-model" {
		t.Fatalf("pi settings slug = %q (dir %s)", got, piDir)
	}

	codexHome := t.TempDir()
	t.Setenv("CODEX_HOME", codexHome)
	_ = os.WriteFile(filepath.Join(codexHome, "config.toml"), []byte("model = \"gpt-5-codex\"\n"), 0o644)
	if got := coreModelSlug(cfg, "codex", ""); got != "gpt-5-codex" {
		t.Fatalf("codex config slug = %q", got)
	}

	dshHome := t.TempDir()
	t.Setenv("DSH_HOME", dshHome)
	_ = os.MkdirAll(filepath.Join(dshHome, "profiles", "headless"), 0o755)
	_ = os.WriteFile(filepath.Join(dshHome, "profiles", "headless", "cordis.patch.yml"),
		[]byte("id: agent-default-model\n  config:\n    model: 'magpie:claude/claude-opus-5-5'\n"), 0o644)
	if got := coreModelSlug(cfg, "dst", ""); got != "magpie-claude-claude-opus-5-5" {
		t.Fatalf("dst config slug = %q", got)
	}

	// 环境变量优先于配置
	t.Setenv("PEER_QODER_MODEL", "env/qoder-model")
	if got := coreModelSlug(cfg, "qoder", ""); got != "env-qoder-model" {
		t.Fatalf("qoder env slug = %q", got)
	}
	// 手动覆盖优先于环境变量
	if got := coreModelSlug(cfg, "qoder", "manual-model"); got != "manual-model" {
		t.Fatalf("qoder round slug = %q", got)
	}
}

func TestRunAskKeepLocks(t *testing.T) {
	e := newCoreTestEnv(t)
	a, out, errb := e.app("")
	rc := a.runAsk(AskOpts{
		Topic:     "tkeep",
		Agent:     "qoder",
		Msg:       "保留锁",
		KeepLocks: true,
	})
	if rc != 0 || strings.TrimSpace(out.String()) != "qoder 回答：保留锁" {
		t.Fatalf("runAsk KeepLocks rc=%d out=%q err=%q", rc, out.String(), errb.String())
	}
	lockDir := filepath.Join(e.topicDir("tkeep"), "lock")
	if !coreDirExists(lockDir) {
		t.Fatal("KeepLocks=true released lock prematurely")
	}
	a.LM.ReleaseAll()
	if coreDirExists(lockDir) {
		t.Fatal("ReleaseAll did not release lock")
	}
}

func TestCLIHelpAndTrailingAgent(t *testing.T) {
	e := newCoreTestEnv(t)

	for _, args := range [][]string{{"--help"}, {"-h"}, {"help"}, {"say", "--help"}, {"discuss", "claude", "-h"}} {
		rc, out, errS := e.run(args, "")
		if rc != 0 || !strings.Contains(out, "peer.sh say") {
			t.Fatalf("%v: rc=%d out=%q err=%q", args, rc, out, errS)
		}
	}

	// agent 别名放在 flag 之后也按同一 agent 绑定
	rc, out, errS := e.run([]string{"say", "--scope", "S1", "--wait", "qoder"}, "居尾 qoder")
	if rc != 0 || !strings.Contains(out, "qoder 回答") {
		t.Fatalf("say trailing agent rc=%d out=%q err=%q", rc, out, errS)
	}
	if !coreFileExists(filepath.Join(e.home, "current", "S1", "qoder")) {
		t.Fatal("say trailing agent did not bind current topic")
	}
	rc, _, errS = e.run([]string{"new", "--scope", "S1", "pi"}, "居尾 pi")
	if rc != 0 {
		t.Fatalf("new trailing agent rc=%d err=%q", rc, errS)
	}
	if !coreFileExists(filepath.Join(e.home, "current", "S1", "pi")) {
		t.Fatal("new trailing agent did not bind current topic")
	}

	// 已有前导 agent 时再给已知别名、未知裸参数或未知 flag 仍拒绝
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{"say", "--scope", "S1", "qoder", "pi"}, "未知参数：pi"},
		{[]string{"say", "--scope", "S1", "--bogus"}, "未知参数：--bogus"},
		{[]string{"say", "--scope", "S1", "nobody"}, "未知参数：nobody"},
	} {
		rc, _, errS := e.run(tc.args, "x")
		if rc != 1 || !strings.Contains(errS, tc.want) {
			t.Fatalf("%v rc=%d err=%q want %q", tc.args, rc, errS, tc.want)
		}
	}
}

func TestLockOwnerReuseAndNarrowGCTopic(t *testing.T) {
	e := newCoreTestEnv(t)

	// 1) Owner start-time mismatch detects PID reuse even when PID is alive (os.Getpid()).
	reusedDir := filepath.Join(e.topicDir("reused-lock"), "lock")
	if err := os.MkdirAll(reusedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(reusedDir, "pid"), []byte(strconv.Itoa(os.Getpid())+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(reusedDir, "owner"), []byte("pid="+strconv.Itoa(os.Getpid())+"\nstart=Mon Jan 01 00:00:00 1999\ncreated=1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, alive := store.LockOwnerAlive(reusedDir); alive {
		t.Fatal("expected LockOwnerAlive to return false when owner start fingerprint mismatches live PID")
	}

	// gc --yes --topic reclaims the stale reused lock without touching unrelated topics.
	otherLock := filepath.Join(e.topicDir("other-stale"), "lock")
	_ = os.MkdirAll(otherLock, 0o755)
	_ = os.WriteFile(filepath.Join(otherLock, "pid"), []byte("999999\n"), 0o644)

	rc, out, errS := e.run([]string{"gc", "--yes", "--topic", "reused-lock"}, "")
	if rc != 0 {
		t.Fatalf("gc --yes --topic reused-lock failed: rc=%d out=%q err=%q", rc, out, errS)
	}
	if coreDirExists(reusedDir) {
		t.Fatal("reused-lock/lock should have been removed")
	}
	if !coreDirExists(otherLock) {
		t.Fatal("narrow --topic gc must not touch other topics")
	}

	// 2) Live owner lock (matching start time) is refused by gc --yes --topic.
	liveDir := filepath.Join(e.topicDir("live-lock"), "lock")
	if !store.TryMutex(liveDir, io.Discard) {
		t.Fatal("TryMutex failed on live-lock")
	}
	defer os.RemoveAll(liveDir)
	if _, alive := store.LockOwnerAlive(liveDir); !alive {
		t.Fatal("expected LockOwnerAlive true for freshly acquired lock")
	}
	rc, _, errS = e.run([]string{"gc", "--yes", "--topic", "live-lock"}, "")
	if rc == 0 || !strings.Contains(errS, "拒绝清理") {
		t.Fatalf("expected gc --yes --topic live-lock to refuse live lock, got rc=%d err=%q", rc, errS)
	}
	if !coreDirExists(liveDir) {
		t.Fatal("live-lock must not be deleted")
	}

	// 3) Cross-locale / cross-TZ invariance of PIDStartTime & no <topicDir>/lock.guard residue.
	origLC, hadLC := os.LookupEnv("LC_ALL")
	origTZ, hadTZ := os.LookupEnv("TZ")
	defer func() {
		if hadLC {
			_ = os.Setenv("LC_ALL", origLC)
		} else {
			_ = os.Unsetenv("LC_ALL")
		}
		if hadTZ {
			_ = os.Setenv("TZ", origTZ)
		} else {
			_ = os.Unsetenv("TZ")
		}
	}()
	_ = os.Setenv("LC_ALL", "zh_CN.UTF-8")
	_ = os.Setenv("TZ", "Asia/Shanghai")
	s1, alive1, err1 := store.PIDStartTime(os.Getpid())
	_ = os.Setenv("LC_ALL", "C")
	_ = os.Setenv("TZ", "UTC")
	s2, alive2, err2 := store.PIDStartTime(os.Getpid())
	if err1 != nil || err2 != nil || !alive1 || !alive2 || s1 == "" || s1 != s2 {
		t.Fatalf("PIDStartTime must be locale/TZ invariant: zh=%q utc=%q", s1, s2)
	}
	if coreFileExists(filepath.Join(e.topicDir("live-lock"), "lock.guard")) {
		t.Fatal("guard file must not pollute topicDir")
	}
}

func TestAgyAliasesRegisteredInCmd(t *testing.T) {
	for _, raw := range []string{"agy", "antigravity", "agy-cli"} {
		ag, err := coreNormalizeAgent(raw)
		if err != nil || ag != "agy" {
			t.Fatalf("coreNormalizeAgent(%q) = (%q, %v), want agy", raw, ag, err)
		}
		if !opsKnownAgent(raw) {
			t.Fatalf("opsKnownAgent(%q) = false, want true", raw)
		}
	}

	e := newCoreTestEnv(t)
	fakeAgy := `#!/bin/sh
echo "agy $*" >> "$CALLS"
printf '%s\n' '{"event":"init","conversation_id":"agy-cli-sess","init":{"model":"gemini-4-neon-high"}}'
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-cli-sess","status":"SUCCESS","response":"agy 回答"}}'
`
	if err := os.WriteFile(filepath.Join(e.bin, "agy"), []byte(fakeAgy), 0o755); err != nil {
		t.Fatal(err)
	}
	rc, out, errS := e.run([]string{"ask", "tagy", "--agent", "antigravity"}, "hi")
	if rc != 0 || strings.TrimSpace(out) != "agy 回答" {
		t.Fatalf("ask --agent antigravity failed: rc=%d out=%q err=%q", rc, out, errS)
	}
	if got := store.MetaGet(e.topicDir("tagy"), "agent"); got != "agy" {
		t.Fatalf("topic agent = %q, want agy", got)
	}
}

func TestSayOmittedAgentUsesConfiguredDefaultAgyAndModel(t *testing.T) {
	e := newCoreTestEnv(t)
	t.Setenv("PEER_DEFAULT_AGENT", "")
	t.Setenv("PEER_AGY_MODEL", "")
	fakeAgy := `#!/bin/sh
echo "agy $*" >> "$CALLS"
printf '%s\n' '{"event":"init","conversation_id":"agy-def-1","init":{"model":"gemini-4-neon-high"}}'
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-def-1","status":"SUCCESS","response":"agy 默认回答"}}'
`
	if err := os.WriteFile(filepath.Join(e.bin, "agy"), []byte(fakeAgy), 0o755); err != nil {
		t.Fatal(err)
	}
	cfgText := "default_agent=agy\nagy_model=gemini-4-neon-high\n"
	if err := os.WriteFile(filepath.Join(e.home, "config"), []byte(cfgText), 0o644); err != nil {
		t.Fatal(err)
	}

	rc, out, errS := e.run([]string{"say", "--scope", "s-def-agy"}, "hello")
	if rc != 0 || strings.TrimSpace(out) != "agy 默认回答" {
		t.Fatalf("say with default_agent=agy failed: rc=%d out=%q err=%q", rc, out, errS)
	}
	callsRaw, _ := os.ReadFile(e.calls)
	calls := string(callsRaw)
	if !strings.Contains(calls, "agy ") || !strings.Contains(calls, "--model gemini-4-neon-high") {
		t.Fatalf("expected agy with --model gemini-4-neon-high, got calls:\n%s", calls)
	}
}

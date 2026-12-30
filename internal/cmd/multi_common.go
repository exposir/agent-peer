// [INPUT]: 依赖 internal/adapter、internal/board、internal/proc 的 RunShell、internal/store 与同包 common.go
// [OUTPUT]: 提供 multiRunAsk 测试接缝、并发错峰辅助、带 PEER_VERIFY_TIMEOUT 进程组超时的 shell 执行器、Worker App 克隆与信号清理上下文
// [POS]: internal/cmd 的多路并发编排共享底座，支撑 spawn.go、discuss.go、discuss_async.go 与 verify.go
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package cmd

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/exposir/agent-peer/internal/adapter"
	"github.com/exposir/agent-peer/internal/board"
	"github.com/exposir/agent-peer/internal/proc"
	"github.com/exposir/agent-peer/internal/store"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// multiRunAsk is the internal seam through which spawn/discuss/verify invoke
// a topic turn. It delegates to App.runAsk in production and can be swapped
// out by tests to exercise scheduling, prompts, and failure paths without
// launching external agent CLIs.
var multiRunAsk = func(a *App, opts AskOpts) int {
	return a.runAsk(opts)
}

var (
	mvHeaderRe  = regexp.MustCompile(`^(@@[A-Za-z0-9_-]+|@[a-z0-9][a-z0-9_-]*)([ \t]+\[[A-Za-z0-9_-]+\])?[ \t]*$`)
	mvUnsafeTag = regexp.MustCompile(`[^A-Za-z0-9_-]+`)
)

// ---------- shared helpers (mv-prefixed to stay disjoint from sibling cmd files) ----------

func mvCheckScope(scope string) error { return validateScopeName(scope) }
func mvCheckTopic(topic string) error { return validateTopicName(topic) }

func mvNeedVal(a *App, args []string, i *int, flag string) (string, bool) {
	if *i+1 >= len(args) || strings.HasPrefix(args[*i+1], "--") {
		a.errf("peer: %s 需要参数", flag)
		return "", false
	}
	*i = *i + 1
	return args[*i], true
}

func mvIsDigits(s string) bool { return cmdDigitsOnly.MatchString(s) }

func mvNormAgent(a *App, raw string) (string, bool) {
	ag, err := store.NormalizeAgent(raw)
	if err != nil {
		a.errf("peer: %s", err)
		return "", false
	}
	return ag, true
}

func mvCheckCLI(a *App, agent string) bool {
	if err := adapter.CheckCLI(agent); err != nil {
		a.errf("peer: %s", err)
		return false
	}
	return true
}

func mvCheckCWD(a *App, cwd string) bool {
	if err := store.CheckCWD(cwd); err != nil {
		a.errf("peer: %s", err)
		return false
	}
	return true
}

func mvFileExists(path string) bool { return nonDirExists(path) }
func mvDirExists(path string) bool  { return dirExists(path) }

func mvAppendLine(path, line string) {
	_ = os.MkdirAll(filepath.Dir(path), 0o755)
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = f.WriteString(line + "\n")
}

func mvWriteFile(path, content string) {
	_ = os.MkdirAll(filepath.Dir(path), 0o755)
	_ = os.WriteFile(path, []byte(content), 0o644)
}

func mvTimestampCompact() string { return time.Now().Format("20060102-150405") }

func mvNowText() string { return time.Now().Format("2006-01-02 15:04:05 MST") }

func mvTrimTrailingNewlines(s string) string { return strings.TrimRight(s, "\n") }

func mvTailBytes(s string, n int) string {
	if n <= 0 || len(s) <= n {
		return s
	}
	return s[len(s)-n:]
}

func mvHeadN(s string, n int) string {
	lines := strings.Split(s, "\n")
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	if len(lines) > n {
		lines = lines[:n]
	}
	if len(lines) == 0 {
		return ""
	}
	return strings.Join(lines, "\n") + "\n"
}

func mvSafeTag(tag, fallback string) string {
	safe := mvUnsafeTag.ReplaceAllString(tag, "-")
	safe = strings.Trim(safe, "-")
	if safe == "" {
		return fallback
	}
	return safe
}

func mvSplitLines(raw string) []string {
	raw = strings.ReplaceAll(raw, "\r\n", "\n")
	lines := strings.Split(raw, "\n")
	for i := range lines {
		lines[i] = strings.TrimSuffix(lines[i], "\r")
	}
	return lines
}

func mvParseHeader(line string) (string, string, bool) {
	m := mvHeaderRe.FindStringSubmatch(line)
	if m == nil {
		return "", "", false
	}
	raw := m[1]
	tag := strings.TrimPrefix(raw, "@@")
	if tag == raw {
		tag = strings.TrimPrefix(raw, "@")
	}
	ag := ""
	if m[2] != "" {
		b := strings.TrimSpace(m[2])
		b = strings.TrimPrefix(b, "[")
		b = strings.TrimSuffix(b, "]")
		ag = strings.TrimSpace(b)
	}
	return tag, ag, true
}

func mvPeerSetting(a *App, key, envKey string) string {
	if v := os.Getenv(envKey); v != "" {
		return v
	}
	return a.Cfg.ConfigGet(key)
}

func mvStaggerSeconds(envName string, def float64) float64 {
	v := strings.TrimSpace(os.Getenv(envName))
	if v == "" {
		return def
	}
	f, err := strconv.ParseFloat(v, 64)
	if err != nil {
		return def
	}
	return f
}

func mvSleepStagger(sec float64) {
	if sec <= 0 {
		return
	}
	time.Sleep(time.Duration(sec * float64(time.Second)))
}

func mvBoardAppend(a *App, root, fromLbl, topic, kind, text string) int {
	rdir := a.topicDir(root)
	if !mvDirExists(rdir) {
		return 0
	}
	p, err := board.AppendPost(rdir, fromLbl, topic, kind, text, nil, nil)
	if err != nil {
		return 0
	}
	return p.Seq
}

func mvBoardReadText(pdir string, opts board.ReadOpts) string {
	res, err := board.Read(pdir, opts)
	if err != nil {
		return ""
	}
	return board.FormatRead(res, opts)
}

func mvTaskListText(pdir string) string {
	counts, tasks, err := board.TaskList(pdir, "", nil, "")
	if err != nil {
		return ""
	}
	return board.FormatTaskList(filepath.Base(filepath.Clean(pdir)), counts, tasks)
}

// mvTaskListCompactText formats the task pool for per-turn LLM prompts, keeping all
// active tasks and capping historical proved tasks when the board grows past 16 items.
func mvTaskListCompactText(pdir string) string {
	counts, tasks, err := board.TaskList(pdir, "", nil, "")
	if err != nil {
		return ""
	}
	const maxFull = 16
	const keepRecentProved = 8
	if len(tasks) <= maxFull {
		return board.FormatTaskList(filepath.Base(filepath.Clean(pdir)), counts, tasks)
	}
	var active []board.Task
	var proved []board.Task
	for _, t := range tasks {
		if t.Status == "proved" {
			proved = append(proved, t)
		} else {
			active = append(active, t)
		}
	}
	omitted := 0
	if len(proved) > keepRecentProved {
		omitted = len(proved) - keepRecentProved
		proved = proved[omitted:]
	}
	shown := make([]board.Task, 0, len(active)+len(proved))
	shown = append(shown, active...)
	shown = append(shown, proved...)
	out := board.FormatTaskList(filepath.Base(filepath.Clean(pdir)), counts, shown)
	if omitted > 0 {
		out += fmt.Sprintf("\n（其余 %d 项历史已 proved 任务已省略，按需用 `peer task list` 查看）", omitted)
	}
	return out
}

type mvStatsJSONPayload struct {
	Topic       string         `json:"topic"`
	Head        int            `json:"head"`
	Posts       int            `json:"posts"`
	Kinds       map[string]int `json:"kinds"`
	Tasks       map[string]int `json:"tasks"`
	Converged   bool           `json:"converged"`
	ConvergeSeq *int           `json:"converge_seq"`
}

func mvStatsJSON(st board.Stats) string {
	kinds := st.Kinds
	if kinds == nil {
		kinds = map[string]int{}
	}
	tasks := st.Tasks
	if tasks == nil {
		tasks = map[string]int{}
	}
	b, err := json.Marshal(mvStatsJSONPayload{
		Topic:       st.Topic,
		Head:        st.Head,
		Posts:       st.Posts,
		Kinds:       kinds,
		Tasks:       tasks,
		Converged:   st.Converged,
		ConvergeSeq: st.ConvergeSeq,
	})
	if err != nil {
		return "{}"
	}
	return string(b)
}

// mvVerifyTimeout resolves PEER_VERIFY_TIMEOUT (seconds) with a 300s default.
func mvVerifyTimeout() time.Duration {
	if raw := strings.TrimSpace(os.Getenv("PEER_VERIFY_TIMEOUT")); raw != "" {
		if sec, err := strconv.Atoi(raw); err == nil && sec > 0 {
			return time.Duration(sec) * time.Second
		}
	}
	return 300 * time.Second
}

// mvRunShellCommand runs cmd in cwd via bash (-lc when login is true), merging
// stdout/stderr like the shell's `2>&1` command substitution, inside an
// isolated process group with a bounded timeout (rc=124 on timeout).
func mvRunShellCommand(cwd, cmd string, login bool) (string, int) {
	timeout := mvVerifyTimeout()
	res, err := proc.RunShell(context.Background(), cwd, cmd, login, timeout)
	out := mvTrimTrailingNewlines(res.Output)
	rc := res.ExitCode
	if err != nil {
		rc = 1
	}
	if res.TimedOut {
		note := fmt.Sprintf("[peer] 验证命令超时（>%ds）：%s", int(timeout/time.Second), cmd)
		if out != "" {
			out += "\n"
		}
		out += note
		rc = 124
	}
	return out, rc
}

func mvGit(dir string, args ...string) (string, error) {
	cmdArgs := append([]string{"-C", dir, "-c", "core.quotepath=false"}, args...)
	out, err := exec.Command("git", cmdArgs...).Output()
	return string(out), err
}

func mvGitOK(dir string, args ...string) bool {
	cmdArgs := append([]string{"-C", dir}, args...)
	return exec.Command("git", cmdArgs...).Run() == nil
}

func mvIsGitRepo(dir string) bool {
	return mvGitOK(dir, "rev-parse", "--git-dir")
}

// mvWorkerApp isolates each concurrent worker's LockManager and config so a
// worker's release/cleanup can never touch another worker's topic locks.
func mvWorkerApp(a *App, maxParallel int, out, err io.Writer) *App {
	cfg := *a.Cfg
	if maxParallel > 0 {
		cfg.MaxParallel = maxParallel
	}
	return &App{
		Cfg:    &cfg,
		Stdin:  a.Stdin,
		Stdout: out,
		Stderr: err,
		LM:     store.NewLockManager(),
	}
}

// mvSignalContext creates a cancellable context that triggers on SIGTERM/SIGINT/SIGHUP.
// Workers receive ctx cancellation so each ExecWithTimeout can cleanly reap its child
// session, write state.json=interrupted, and release locks; a 5s watchdog forces cleanup
// and exit 143 only if graceful teardown stalls.
func mvSignalContext(a *App, dirsFn func() []string) (context.Context, func()) {
	ctx, cancel := context.WithCancel(context.Background())
	ch := make(chan os.Signal, 2)
	signal.Notify(ch, syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP)
	done := make(chan struct{})
	var once sync.Once
	go func() {
		select {
		case <-ch:
			cancel()
			select {
			case <-done:
				return
			case <-time.After(5 * time.Second):
				myPID := strconv.Itoa(os.Getpid())
				for _, d := range dirsFn() {
					lockDir := filepath.Join(d, "lock")
					if mvDirExists(lockDir) {
						proc.ReapStale(lockDir, a.Cfg.RoundsDir(), io.Discard)
					}
					if store.ReadTrim(filepath.Join(lockDir, "pid")) == myPID {
						_ = os.RemoveAll(lockDir)
					}
				}
				a.LM.ReleaseAll()
				os.Exit(143)
			}
		case <-done:
			signal.Stop(ch)
		}
	}()
	return ctx, func() {
		once.Do(func() {
			signal.Stop(ch)
			close(done)
			cancel()
		})
	}
}

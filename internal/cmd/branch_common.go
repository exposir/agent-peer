// [INPUT]: 依赖 internal/adapter、internal/board、internal/store 与同包 common.go 校验器及 opsGitMainTop 仓库根解析器
// [OUTPUT]: 提供分支命令共享辅助、主锚点自动创建（brEnsureForkRoot）以及 fork/merge 提示词组装器
// [POS]: internal/cmd 的分支拓扑公共支撑层，供 branch_fork_drop.go 与 branch_merge_wait.go 复用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package cmd

import (
	"fmt"
	"github.com/exposir/agent-peer/internal/adapter"
	"github.com/exposir/agent-peer/internal/board"
	"github.com/exposir/agent-peer/internal/store"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var brQuoteRe = regexp.MustCompile(`(?m)^> ?`)

const brForkDeliverable = "最后一段给出可直接转交主会话的结论：做了什么、改了哪些文件（路径）、关键证据、没做完或有风险的点。"

// ---------- shared helpers (prefixed br to avoid collisions across cmd files) ----------

func brFail(a *App, format string, args ...any) int {
	fmt.Fprintf(a.Stderr, "peer: "+format+"\n", args...)
	return 1
}

func brNeedVal(a *App, args []string, i int) (string, bool) {
	if i+1 >= len(args) {
		a.errf("peer: %s 需要参数", args[i])
		return "", false
	}
	return args[i+1], true
}

func brExists(p string) bool             { return pathExists(p) }
func brIsDir(p string) bool              { return dirExists(p) }
func brFileExists(p string) bool         { return nonDirExists(p) }
func brCheckTopic(a *App, t string) bool { return checkTopicOrErr(a, t) }
func brCheckScope(a *App, s string) bool { return checkScopeOrErr(a, s) }
func brCheckUses(a *App, u string) bool  { return checkUsesOrErr(a, u) }

func brCheckCWD(a *App, cwd string) bool {
	if !brIsDir(cwd) {
		a.errf("peer: 工作目录不存在：%s", cwd)
		return false
	}
	return true
}

func brCheckCLI(a *App, agent string) bool {
	cli := store.AgentCLI(agent)
	if _, err := exec.LookPath(cli); err != nil {
		a.errf("peer: %s 的命令行 %s 没装", agent, cli)
		return false
	}
	return true
}

func brReadMsg(a *App) (string, bool) {
	msg := strings.TrimRight(a.readAllStdin(), "\n")
	if strings.TrimSpace(msg) == "" {
		a.errf("peer: 消息为空（从 stdin 传入，例如 heredoc）")
		return "", false
	}
	return msg, true
}

func brReadStdinNotes(a *App) string {
	return strings.TrimRight(a.readStdinIfNotTTY(), "\n")
}

func brReadFileStripNL(path string) string { return readFileTrimRightNL(path) }

func brEnvInt(name string, def int) int {
	v := strings.TrimSpace(os.Getenv(name))
	if v == "" {
		return def
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return def
	}
	return n
}

func brNow() string {
	return time.Now().Format("2006-01-02 15:04:05 MST")
}

func brDetectedScope() string { return detectedHostScope() }
func brDefaultScope() string  { return defaultHostScope() }
func brPeerFrom() string      { return resolvePeerFrom() }

func brRootTopicOf(a *App, topic string) string {
	return a.Cfg.RootTopicOf(topic)
}

func brBoardAppend(a *App, root, from, topic, kind, text string) {
	rdir := a.topicDir(root)
	if !brIsDir(rdir) {
		return
	}
	_, _ = board.AppendPost(rdir, from, topic, kind, text, nil, nil)
}

func brLockAlive(a *App, topicDir string) (int, bool) {
	return store.LockOwnerAlive(filepath.Join(topicDir, "lock"))
}

func brLinesContain(path, want string) bool {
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

func brWaitMutex(a *App, lockDir, desc string) bool {
	lim := brEnvInt("PEER_WAIT", 3600)
	step := brEnvInt("PEER_WAIT_STEP", 5)
	if step <= 0 {
		step = 1
	}
	if store.TryMutex(lockDir, a.Stderr) {
		return true
	}
	pid := store.ReadTrim(filepath.Join(lockDir, "pid"))
	fmt.Fprintf(a.Stderr, "[peer] %s 被占用（进程 %s），排队等待，最多 %d 秒\n", desc, pid, lim)
	waited := 0
	for {
		if waited >= lim {
			fmt.Fprintf(a.Stderr, "peer: 排队超过 %d 秒，%s 仍被占用\n", lim, desc)
			return false
		}
		time.Sleep(time.Duration(step) * time.Second)
		waited += step
		if store.TryMutex(lockDir, a.Stderr) {
			fmt.Fprintf(a.Stderr, "[peer] %s 排队结束（约 %d 秒）\n", desc, waited)
			return true
		}
	}
}

// ---------- git helpers ----------

func brGit(dir string, args ...string) (string, error) {
	cmd := exec.Command("git", append([]string{"-C", dir, "-c", "core.quotepath=false"}, args...)...)
	out, err := cmd.Output()
	return string(out), err
}

func brCountNonEmptyLines(s string) int {
	s = strings.TrimRight(s, "\n")
	if s == "" {
		return 0
	}
	n := 0
	for _, ln := range strings.Split(s, "\n") {
		if ln != "" {
			n++
		}
	}
	return n
}

func brAheadCount(repo, branch, fallback string) string {
	out, err := brGit(repo, "rev-list", "--count", "HEAD.."+branch)
	if err != nil {
		return fallback
	}
	v := strings.TrimSpace(out)
	if v == "" {
		return fallback
	}
	return v
}

func brIsNonNegInt(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

func brGitMainTop(dir string) string { return opsGitMainTop(dir) }

func brGitTop(dir string) string {
	out, err := brGit(dir, "rev-parse", "--show-toplevel")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(out)
}

func brWarnSameRepo(a *App, scope, cwd string) {
	top := brGitTop(cwd)
	if top == "" {
		return
	}
	data, err := os.ReadFile(a.Cfg.CurrentFile(scope, ".topics"))
	if err != nil {
		return
	}
	for _, t := range strings.Split(string(data), "\n") {
		if t == "" {
			continue
		}
		d := a.topicDir(t)
		if _, alive := brLockAlive(a, d); !alive {
			continue
		}
		c := store.ParseKV(filepath.Join(d, "lock", "info"))["cwd"]
		if c == "" {
			c = store.MetaGet(d, "cwd")
		}
		if c == "" {
			continue
		}
		if ct := brGitTop(c); ct != top {
			continue
		}
		a.errf("[peer] 注意：话题 %s 正在同一个 git 工作树（%s）里跑；两边会改同一批文件时，给分支用 git worktree（--cwd 指向它），或改用 say --wait 排队", t, top)
	}
}

// ---------- fork prompt helpers ----------

func brTailLines(s string, n int) string {
	if n <= 0 {
		return ""
	}
	hasTrail := strings.HasSuffix(s, "\n")
	body := s
	if hasTrail {
		body = s[:len(s)-1]
	}
	lines := strings.Split(body, "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	out := strings.Join(lines, "\n")
	if hasTrail {
		out += "\n"
	}
	return out
}

func brForkContext(srcDir string, lines, chars int) string {
	if chars <= 0 {
		return ""
	}
	data, err := os.ReadFile(filepath.Join(srcDir, "transcript.md"))
	if err != nil {
		return ""
	}
	s := brTailLines(string(data), lines)
	s = brQuoteRe.ReplaceAllString(s, "")
	s = strings.ToValidUTF8(s, "�")
	runes := []rune(s)
	if len(runes) > chars {
		runes = runes[len(runes)-chars:]
	}
	return strings.TrimRight(string(runes), "\n")
}

func brForkPrompt(rootFrom, inheritNote, ctxTopic, ctx, task, wtNote string) string {
	return fmt.Sprintf("[并行分支] 你在一个新会话里接手主话题 %s 分出的一个子任务%s；如需查看其他并行成员进展，可运行 peer read %s（发布关键结论可运行 peer post --topic %s）。\n\n## 源话题（%s）最近的记录（背景，按时间顺序，可能被截断）\n\n%s\n\n## 本分支任务\n\n%s%s\n\n## 交付要求\n\n%s",
		rootFrom, inheritNote, rootFrom, rootFrom, ctxTopic, ctx, task, wtNote, brForkDeliverable)
}

func brWorktreeNote(wtDir, wtBranch, baseSHA string) string {
	short := baseSHA
	if len(short) > 12 {
		short = short[:12]
	}
	return fmt.Sprintf("\n\n## 隔离工作树（Worktree）\n\n你在独立 git worktree（目录：%s，分支：%s，基线：%s）里工作：\n- 所有代码改动完成后直接 git commit 到当前分支（%s），不要切分支、不要改主工作树、不要 push。\n- 完成后由协调方执行合并与清理。",
		wtDir, wtBranch, short, wtBranch)
}

func brSingleMergeMsg(b, agent, session string, turns int, task, ans, notes, bdir string) string {
	var sb strings.Builder
	fmt.Fprintf(&sb, "[分支合并] 并行分支 %s（%s，会话 %s，%d 轮）已结束。把下面的结果并入你的上下文，之后与它相关的追问都在本会话进行。只需回复：确认收到、它和你手上的工作有没有冲突（文件、结论）、需要协调方注意的点；不要重做分支的工作。\n\n## 分支任务\n\n%s\n\n## 分支最终回答\n\n%s\n",
		b, agent, session, turns, task, ans)
	if notes != "" {
		sb.WriteString("\n## 协调方核对意见\n\n")
		sb.WriteString(notes)
	}
	sb.WriteString("\n\n（分支完整记录：")
	sb.WriteString(bdir)
	sb.WriteString("/transcript.md）")
	return sb.String()
}

func brBatchMergeMsg(nBranches int, summaryList, batchBody, notes string, digest bool) string {
	if digest {
		return fmt.Sprintf("[分支汇总合并] 共 %d 个并行分支已归档（%s）。把以下经协调方核对去噪后的综合结论并入你的上下文，后续推进以此为准；只需回复确认收到、与当前工作的衔接或冲突点，不要重做分支工作。\n\n## 综合结论与关键证据\n\n%s",
			nBranches, summaryList, notes)
	}
	msg := fmt.Sprintf("[批量分支合并] 共 %d 个并行分支已结束（%s）。把以下各分支结论并入你的上下文；只需回复确认收到、有无冲突及注意点，不要重做分支工作。\n%s",
		nBranches, summaryList, batchBody)
	if notes != "" {
		msg += "\n## 协调方核对意见\n\n" + notes
	}
	return msg
}

func brWorkspaceKey(dir string) string {
	dir = strings.TrimSpace(dir)
	if dir == "" {
		return ""
	}
	if top := store.GitMainTop(dir); top != "" {
		if real, err := filepath.EvalSymlinks(top); err == nil {
			return real
		}
		return filepath.Clean(top)
	}
	if real, err := filepath.EvalSymlinks(dir); err == nil {
		return real
	}
	return filepath.Clean(dir)
}

func brValidRootTopic(a *App, topic string) bool {
	if validateTopicName(topic) != nil {
		return false
	}
	dir := a.topicDir(topic)
	return brFileExists(filepath.Join(dir, "meta")) && !brFileExists(filepath.Join(dir, "parent"))
}

func brForkRootTTL() time.Duration {
	sec := brEnvInt("PEER_FORK_ROOT_TTL_SEC", 7200)
	if sec <= 0 {
		return 0
	}
	return time.Duration(sec) * time.Second
}

func brTopicModTime(dir string) time.Time {
	var newest time.Time
	for _, name := range []string{"state.json", "meta"} {
		if st, err := os.Stat(filepath.Join(dir, name)); err == nil && st.ModTime().After(newest) {
			newest = st.ModTime()
		}
	}
	return newest
}

func brRootReusableForFork(a *App, topic, cwd string, ttl time.Duration) bool {
	if !brValidRootTopic(a, topic) {
		return false
	}
	dir := a.topicDir(topic)
	if cwd != "" {
		if existCWD := store.MetaGet(dir, "cwd"); existCWD != "" && brWorkspaceKey(cwd) != brWorkspaceKey(existCWD) {
			return false
		}
	}
	if ttl > 0 {
		if _, alive := store.LockOwnerAlive(filepath.Join(dir, "lock")); !alive {
			if mt := brTopicModTime(dir); !mt.IsZero() && time.Since(mt) > ttl {
				return false
			}
		}
	}
	return true
}

func brResolveExistingScopeRoot(a *App, scope, agent, cwd string) string {
	ttl := brForkRootTTL()
	if agent != "" {
		if t := a.readCurrent(scope, agent); brRootReusableForFork(a, t, cwd, ttl) {
			return t
		}
	}
	if t := a.Cfg.ScopeActiveMainTopic(scope); brRootReusableForFork(a, t, cwd, ttl) {
		return t
	}
	return ""
}

// brEnsureForkRoot resolves an active root topic in scope, or atomically creates
// a shared session=anchor root so concurrent cold-start `peer fork` calls in the
// same scope/workspace all group under a single coordinator parent without
// polluting current/<scope>/<agent> (preserving `peer say` semantics).
func brEnsureForkRoot(a *App, scope, agent, cwd string) (string, string, int) {
	if existing := brResolveExistingScopeRoot(a, scope, agent, cwd); existing != "" {
		return existing, agent, 0
	}

	var from string
	resolvedAgent := agent
	rc := 0
	guardKey := filepath.Join(a.Cfg.PeerHome, "scope-anchor-"+scope)
	store.WithLockGuard(guardKey, func() bool {
		if existing := brResolveExistingScopeRoot(a, scope, agent, cwd); existing != "" {
			from = existing
			return true
		}

		if anc := a.readCurrent(scope, ".anchor"); brRootReusableForFork(a, anc, cwd, brForkRootTTL()) {
			from = anc
			return true
		}

		anchorAgent := agent
		if anchorAgent == "" {
			var derr error
			anchorAgent, derr = adapter.DefaultAgentFor(a.Cfg)
			if derr != nil {
				rc = brFail(a, "%s", derr.Error())
				return false
			}
			a.errf("[peer] 未指定 agent，按优先顺序用 %s", anchorAgent)
		}
		if !brCheckCLI(a, anchorAgent) {
			rc = 1
			return false
		}
		anchorCWD := cwd
		if anchorCWD == "" {
			anchorCWD = corePwd()
		}
		if !brCheckCWD(a, anchorCWD) {
			rc = 1
			return false
		}

		_ = os.MkdirAll(filepath.Join(a.Cfg.PeerHome, "topics"), 0o755)
		base := "fork-" + time.Now().Format("20060102-150405")
		cand := base
		for idx := 2; ; idx++ {
			pdir := a.topicDir(cand)
			if err := os.Mkdir(pdir, 0o755); err == nil {
				_ = os.MkdirAll(filepath.Join(pdir, "raw"), 0o755)
				_ = store.MetaWrite(pdir, anchorAgent, "anchor", anchorCWD)
				_ = store.AppendTranscript(pdir, brPeerFrom()+" → fork",
					fmt.Sprintf("[并行分支] 自动新建主锚点 %s（作用域 %s）", cand, scope))
				_ = store.StateWrite(pdir, "waiting", 0, "主 Agent 并行编排锚点", "")
				cd := a.currentDir(scope)
				_ = os.MkdirAll(cd, 0o755)
				_ = store.AtomicWriteFile(filepath.Join(cd, ".anchor"), []byte(cand+"\n"), 0o644)
				_ = store.AppendUniqueLine(filepath.Join(cd, ".topics"), cand)
				a.errf("[peer] 作用域 %s 无主话题，自动新建主锚点 %s（同作用域并行 fork 自动归集到此主任务）", scope, cand)
				from = cand
				resolvedAgent = anchorAgent
				return true
			} else if !os.IsExist(err) {
				rc = brFail(a, "创建主锚点目录失败：%v", err)
				return false
			}
			cand = fmt.Sprintf("%s-%d", base, idx)
		}
	})
	return from, resolvedAgent, rc
}

func brPWD() string {
	if wd, err := os.Getwd(); err == nil {
		return wd
	}
	return os.Getenv("PWD")
}

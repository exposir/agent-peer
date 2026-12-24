package cmd

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/exposir/agent-peer/internal/board"
	"github.com/exposir/agent-peer/internal/gitwt"
	"github.com/exposir/agent-peer/internal/store"
)

var (
	brTopicRe  = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
	brUsesRe   = regexp.MustCompile(`^[a-z0-9_-]+(,[a-z0-9_-]+)*$`)
	brDigitsRe = regexp.MustCompile(`^[0-9]+$`)
	brQuoteRe  = regexp.MustCompile(`(?m)^> ?`)
)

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

func brExists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

func brIsDir(p string) bool {
	if p == "" {
		return false
	}
	st, err := os.Stat(p)
	return err == nil && st.IsDir()
}

func brFileExists(p string) bool {
	if p == "" {
		return false
	}
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func brCheckTopic(a *App, t string) bool {
	if t == "" || t == "." || t == ".." || !brTopicRe.MatchString(t) {
		a.errf("peer: 话题名只能用字母、数字、点、下划线、连字符（不能是 . 或 ..）：%s", t)
		return false
	}
	return true
}

func brCheckScope(a *App, s string) bool {
	if s == "" || s == "." || s == ".." || !brTopicRe.MatchString(s) {
		a.errf("peer: 作用域只能用字母、数字、点、下划线、连字符（不能是 . 或 ..）：%s", s)
		return false
	}
	return true
}

func brCheckUses(a *App, u string) bool {
	if u == "" {
		return true
	}
	if !brUsesRe.MatchString(u) {
		a.errf("peer: --uses 只能是逗号分隔的小写资源名（如 phone,deploy）：%s", u)
		return false
	}
	return true
}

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

func brReadFileStripNL(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimRight(string(b), "\n")
}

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

func brDetectedScope() string {
	if v, ok := os.LookupEnv("PEER_SCOPE"); ok {
		return v
	}
	hi := store.DetectHost()
	if hi.Host == "" || hi.SID == "" {
		return ""
	}
	if hi.Host == "claude" {
		return hi.SID
	}
	return hi.Host + "-" + hi.SID
}

func brDefaultScope() string {
	s := brDetectedScope()
	if s == "" {
		return "default"
	}
	return s
}

func brPeerFrom() string {
	if v := os.Getenv("PEER_FROM"); v != "" {
		return v
	}
	if _, ok := os.LookupEnv("PEER_SCOPE"); ok {
		return "user"
	}
	hi := store.DetectHost()
	if hi.Host != "" {
		return hi.Host
	}
	return "user"
}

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
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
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

// brGitMainTop mirrors peer.sh:git_main_top (linked worktrees resolve to the main repo root;
// non-git directories resolve to their canonical absolute path).
func brGitMainTop(dir string) string {
	if dir == "" {
		return ""
	}
	st, err := os.Stat(dir)
	if err != nil || !st.IsDir() {
		return dir
	}
	if out, err := brGit(dir, "rev-parse", "--git-common-dir"); err == nil {
		cdir := strings.TrimSpace(out)
		if cdir != "" {
			if absCdir := brResolveExisting(dir, cdir); absCdir != "" {
				if filepath.Base(absCdir) == ".git" {
					return filepath.Dir(absCdir)
				}
			}
			if topOut, err2 := brGit(dir, "rev-parse", "--show-toplevel"); err2 == nil {
				top := strings.TrimSpace(topOut)
				if top != "" {
					if absTop := brResolveExisting(dir, top); absTop != "" {
						return absTop
					}
					return top
				}
			}
		}
	}
	if real, err := filepath.EvalSymlinks(dir); err == nil {
		if abs, err2 := filepath.Abs(real); err2 == nil {
			return abs
		}
		return real
	}
	if abs, err := filepath.Abs(dir); err == nil {
		return abs
	}
	return dir
}

func brResolveExisting(base, p string) string {
	if !filepath.IsAbs(p) {
		p = filepath.Join(base, p)
	}
	p = filepath.Clean(p)
	abs, err := filepath.Abs(p)
	if err != nil {
		abs = p
	}
	real, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return ""
	}
	return real
}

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
	if topic == "" || !brTopicRe.MatchString(topic) {
		return false
	}
	dir := a.topicDir(topic)
	return brFileExists(filepath.Join(dir, "meta")) && !brFileExists(filepath.Join(dir, "parent"))
}

func brResolveExistingScopeRoot(a *App, scope, agent string) string {
	if agent != "" {
		if t := a.readCurrent(scope, agent); brValidRootTopic(a, t) {
			return t
		}
	}
	if t := a.Cfg.ScopeActiveMainTopic(scope); brValidRootTopic(a, t) {
		return t
	}
	return ""
}

// brEnsureForkRoot resolves an active root topic in scope, or atomically creates
// a shared session=anchor root so concurrent cold-start `peer fork` calls in the
// same scope/workspace all group under a single coordinator parent without
// polluting current/<scope>/<agent> (preserving `peer say` semantics).
func brEnsureForkRoot(a *App, scope, agent, cwd string) (string, string, int) {
	if existing := brResolveExistingScopeRoot(a, scope, agent); existing != "" {
		return existing, agent, 0
	}

	var from string
	resolvedAgent := agent
	rc := 0
	guardKey := filepath.Join(a.Cfg.PeerHome, "scope-anchor-"+scope)
	store.WithLockGuard(guardKey, func() bool {
		if existing := brResolveExistingScopeRoot(a, scope, agent); existing != "" {
			from = existing
			return true
		}

		if anc := a.readCurrent(scope, ".anchor"); brValidRootTopic(a, anc) {
			if cwd == "" || brWorkspaceKey(cwd) == brWorkspaceKey(store.MetaGet(a.topicDir(anc), "cwd")) {
				from = anc
				return true
			}
		}

		anchorAgent := agent
		if anchorAgent == "" {
			for _, cand := range store.AgentOrder {
				if _, err := exec.LookPath(store.AgentCLI(cand)); err == nil {
					anchorAgent = cand
					break
				}
			}
			if anchorAgent == "" {
				rc = brFail(a, "没有可用的 agent 命令行（%s 都没装）", strings.Join(store.AgentOrder, " "))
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

// ---------- fork ----------

func (a *App) cmdFork(args []string) int {
	agent := ""
	scope := brDefaultScope()
	from, inherit, name, cwd, uses, model := "", "", "", "", "", ""
	readonly, offline, worktree := false, false, false
	baseRef := "HEAD"

	if len(args) > 0 && args[0] != "" && !strings.HasPrefix(args[0], "--") {
		ag, err := store.NormalizeAgent(args[0])
		if err != nil {
			return brFail(a, "%s", err.Error())
		}
		agent = ag
		args = args[1:]
	}
	for i := 0; i < len(args); {
		arg := args[i]
		switch arg {
		case "--scope":
			v, ok := brNeedVal(a, args, i)
			if !ok {
				return 1
			}
			scope = v
			i += 2
		case "--uses":
			v, ok := brNeedVal(a, args, i)
			if !ok {
				return 1
			}
			uses = v
			i += 2
		case "--from":
			v, ok := brNeedVal(a, args, i)
			if !ok {
				return 1
			}
			from = v
			i += 2
		case "--inherit":
			v, ok := brNeedVal(a, args, i)
			if !ok {
				return 1
			}
			inherit = v
			i += 2
		case "--name":
			v, ok := brNeedVal(a, args, i)
			if !ok {
				return 1
			}
			name = v
			i += 2
		case "--cwd":
			v, ok := brNeedVal(a, args, i)
			if !ok {
				return 1
			}
			cwd = v
			i += 2
		case "--worktree":
			worktree = true
			i++
		case "--base":
			v, ok := brNeedVal(a, args, i)
			if !ok {
				return 1
			}
			baseRef = v
			i += 2
		case "--readonly":
			readonly = true
			i++
		case "--offline":
			offline = true
			i++
		case "--model":
			v, ok := brNeedVal(a, args, i)
			if !ok {
				return 1
			}
			model = v
			i += 2
		default:
			if agent == "" {
				if ag, err := store.NormalizeAgent(arg); err == nil {
					agent = ag
					i++
					continue
				}
			}
			return brFail(a, "未知参数：%s", arg)
		}
	}

	if !brCheckScope(a, scope) {
		return 1
	}
	if !brCheckUses(a, uses) {
		return 1
	}
	if err := store.CheckTag(name); err != nil {
		return brFail(a, "%s", err.Error())
	}
	task, ok := brReadMsg(a)
	if !ok {
		return 1
	}
	if cwd != "" && !brCheckCWD(a, cwd) {
		return 1
	}
	if inherit != "" {
		if !brCheckTopic(a, inherit) {
			return 1
		}
		if !brFileExists(filepath.Join(a.topicDir(inherit), "meta")) {
			return brFail(a, "待继承的源话题不存在：%s", inherit)
		}
		if from == "" {
			from = brRootTopicOf(a, inherit)
		}
	}
	if from == "" {
		resolvedFrom, resolvedAgent, rc := brEnsureForkRoot(a, scope, agent, cwd)
		if rc != 0 {
			return rc
		}
		from = resolvedFrom
		if agent == "" && resolvedAgent != "" {
			agent = resolvedAgent
		}
	}
	if !brCheckTopic(a, from) {
		return 1
	}
	pdir := a.topicDir(from)
	if !brFileExists(filepath.Join(pdir, "meta")) {
		return brFail(a, "主话题不存在：%s", from)
	}
	maxDepth := brEnvInt("PEER_MAX_DEPTH", 3)
	if maxDepth < 1 {
		maxDepth = 1
	}
	if curDepth := a.Cfg.TopicDepth(from); curDepth >= maxDepth {
		topRoot := a.Cfg.RootTopicOf(from)
		return brFail(a, "%s 已达最大嵌套分支深度（%d 层，上限 %d），请回到上层主话题分支：--from %s（或用 --inherit %s 继承其上下文）", from, curDepth, maxDepth, topRoot, from)
	}

	ctxTopic := from
	if inherit != "" {
		ctxTopic = inherit
	}
	srcDir := a.topicDir(ctxTopic)
	rootFrom := from
	inheritNote := ""
	if inherit != "" && inherit != from {
		inheritNote = fmt.Sprintf("（继承自 %s 上下文）", inherit)
	}
	if agent == "" {
		ag, err := store.NormalizeAgent(store.MetaGet(srcDir, "agent"))
		if err != nil {
			return brFail(a, "%s", err.Error())
		}
		agent = ag
	}
	if !brCheckCLI(a, agent) {
		return 1
	}
	if cwd == "" {
		cwd = store.MetaGet(pdir, "cwd")
	}
	if !brIsDir(cwd) {
		cwd = store.MetaGet(srcDir, "cwd")
	}
	if !brCheckCWD(a, cwd) {
		return 1
	}

	repoRoot, baseSHA := "", ""
	if worktree {
		repoRoot = brGitMainTop(cwd)
		if _, err := brGit(repoRoot, "rev-parse", "--git-dir"); err != nil {
			return brFail(a, "--worktree 只能在 git 仓库里使用：%s", cwd)
		}
		out, err := brGit(repoRoot, "rev-parse", "--verify", baseRef+"^{commit}")
		if err != nil {
			return brFail(a, "无效的 --base 引用：%s", baseRef)
		}
		baseSHA = strings.TrimSpace(out)
	} else {
		brWarnSameRepo(a, scope, cwd)
	}

	n := 1
	var b, bdir string
	for {
		for {
			b = fmt.Sprintf("%s.b%d", rootFrom, n)
			if name != "" {
				b += "-" + name
			}
			if !brExists(a.topicDir(b)) {
				break
			}
			n++
		}
		bdir = a.topicDir(b)
		arc := a.Cfg.Admit(a.LM, b, scope, false, a.Stderr)
		if arc == 0 {
			if brFileExists(filepath.Join(bdir, "parent")) || brFileExists(filepath.Join(bdir, "meta")) {
				_ = os.RemoveAll(filepath.Join(bdir, "lock"))
				a.LM.ReleaseAll()
				n++
				continue
			}
			break
		}
		if arc == 1 {
			n++
			continue
		}
		return 3
	}

	wtBranch := ""
	wtNote := ""
	if worktree {
		info, err := gitwt.Create(a.Cfg, b, repoRoot, baseRef)
		if err != nil {
			return brFail(a, "%s", err.Error())
		}
		wtBranch = info.Branch
		baseSHA = info.BaseSHA
		cwd = info.Path
		wtNote = brWorktreeNote(info.Path, info.Branch, baseSHA)
		a.errf("[peer] 新分支 %s（主话题 %s%s；worktree=%s 分支=%s；结束后用 merge --land 收敛）",
			b, rootFrom, inheritNote, info.Path, info.Branch)
	} else {
		a.errf("[peer] 新分支 %s（主话题 %s%s；不改当前话题，结束后用 merge 收敛）", b, rootFrom, inheritNote)
	}

	_ = os.MkdirAll(bdir, 0o755)
	_ = os.WriteFile(filepath.Join(bdir, "parent"), []byte(rootFrom+"\n"), 0o644)
	_ = os.WriteFile(filepath.Join(bdir, "task"), []byte(task+"\n"), 0o644)
	if f, err := os.OpenFile(filepath.Join(pdir, "branches"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644); err == nil {
		_, _ = f.WriteString(b + "\n")
		_ = f.Close()
	}
	forkText := task
	if wtBranch != "" {
		forkText += " [branch=" + wtBranch + "]"
	}
	boardRoot := a.Cfg.RootTopicOf(rootFrom)
	brBoardAppend(a, boardRoot, brPeerFrom(), b, "fork", forkText)

	forkLines := brEnvInt("PEER_FORK_LINES", 200)
	forkChars := brEnvInt("PEER_FORK_CHARS", 16000)
	ctx := brForkContext(srcDir, forkLines, forkChars)
	prompt := brForkPrompt(boardRoot, inheritNote, ctxTopic, ctx, task, wtNote)

	return a.runAsk(AskOpts{
		Topic:    b,
		Agent:    agent,
		CWD:      cwd,
		Uses:     uses,
		Model:    model,
		Readonly: effectiveReadonly(readonly),
		Offline:  effectiveOffline(offline),
		Msg:      prompt,
		GoalHint: prompt,
	})
}

// ---------- merge ----------

func (a *App) cmdMerge(args []string) int {
	var branches []string
	scope := brDefaultScope()
	model, unmerged, from, digest, noAsk, checkOnly, land, cleanup := "", false, "", false, false, false, false, false

	for i := 0; i < len(args); {
		arg := args[i]
		switch arg {
		case "--scope":
			v, ok := brNeedVal(a, args, i)
			if !ok {
				return 1
			}
			scope = v
			i += 2
		case "--model":
			v, ok := brNeedVal(a, args, i)
			if !ok {
				return 1
			}
			model = v
			i += 2
		case "--from":
			v, ok := brNeedVal(a, args, i)
			if !ok {
				return 1
			}
			from = v
			i += 2
		case "--unmerged":
			unmerged = true
			i++
		case "--digest":
			digest = true
			i++
		case "--no-ask":
			noAsk = true
			i++
		case "--check":
			checkOnly = true
			i++
		case "--land":
			land = true
			i++
		case "--cleanup":
			cleanup = true
			i++
		default:
			if strings.HasPrefix(arg, "--") {
				return brFail(a, "未知参数：%s", arg)
			}
			branches = append(branches, arg)
			i++
		}
	}

	if !brCheckScope(a, scope) {
		return 1
	}
	if unmerged && len(branches) > 0 {
		return brFail(a, "merge 不能同时传分支名和 --unmerged")
	}

	if unmerged {
		if from == "" {
			activeM := a.Cfg.ScopeActiveMainTopic(scope)
			activeHasUnmerged := false
			if activeM != "" && brFileExists(filepath.Join(a.topicDir(activeM), "branches")) {
				for _, bCand := range store.ReadLines(filepath.Join(a.topicDir(activeM), "branches")) {
					if bCand != "" && brFileExists(filepath.Join(a.topicDir(bCand), "parent")) && !brFileExists(filepath.Join(a.topicDir(bCand), "merged")) {
						activeHasUnmerged = true
						break
					}
				}
			}
			if activeHasUnmerged {
				from = activeM
			} else if brFileExists(a.Cfg.CurrentFile(scope, ".topics")) {
				for _, cand := range store.ReadLines(a.Cfg.CurrentFile(scope, ".topics")) {
					if cand == "" {
						continue
					}
					cdDir := a.topicDir(cand)
					if !(brFileExists(filepath.Join(cdDir, "meta")) && !brFileExists(filepath.Join(cdDir, "parent")) && brFileExists(filepath.Join(cdDir, "branches"))) {
						continue
					}
					for _, bCand := range store.ReadLines(filepath.Join(cdDir, "branches")) {
						if bCand != "" && brFileExists(filepath.Join(a.topicDir(bCand), "parent")) && !brFileExists(filepath.Join(a.topicDir(bCand), "merged")) {
							from = cand
							break
						}
					}
				}
			}
			if from == "" {
				from = activeM
			}
			if from == "" {
				return brFail(a, "作用域 %s 里没有带未合并分支的主话题（可用 --from 指定）", scope)
			}
		}
		if !brCheckTopic(a, from) {
			return 1
		}
		pdirU := a.topicDir(from)
		if !brFileExists(filepath.Join(pdirU, "meta")) {
			return brFail(a, "主话题不存在：%s", from)
		}
		if !brFileExists(filepath.Join(pdirU, "branches")) {
			if brFileExists(filepath.Join(pdirU, "parent")) {
				return brFail(a, "%s 本身是分支，不能作为 --from 主话题", from)
			}
			return brFail(a, "主话题 %s 没有任何分支", from)
		}
		for _, bc := range store.ReadLines(filepath.Join(pdirU, "branches")) {
			if bc == "" {
				continue
			}
			if brFileExists(filepath.Join(a.topicDir(bc), "parent")) &&
				!brFileExists(filepath.Join(a.topicDir(bc), "merged")) &&
				!brFileExists(filepath.Join(a.topicDir(bc), "closed")) {
				branches = append(branches, bc)
			}
		}
		if len(branches) == 0 {
			return brFail(a, "主话题 %s 没有待合并的分支", from)
		}
	}

	if len(branches) == 0 {
		return brFail(a, "merge 需要分支话题名，或传 --unmerged")
	}

	if checkOnly {
		crc := 0
		for _, cb := range branches {
			if !brCheckTopic(a, cb) {
				return 1
			}
			cbdir := a.topicDir(cb)
			if !brFileExists(filepath.Join(cbdir, "parent")) {
				return brFail(a, "%s 不是分支", cb)
			}
			if _, alive := brLockAlive(a, cbdir); alive {
				a.outf("分支 %s：仍有轮次在跑", cb)
				crc = 1
				continue
			}
			out, err := gitwt.PreflightOne(cbdir)
			if out != "" {
				fmt.Fprint(a.Stdout, out)
			}
			if err != nil {
				crc = 1
			}
		}
		return crc
	}

	landedSet := make(map[string]bool)
	if land {
		for _, lb := range branches {
			if rc := a.brPrecheckLand(lb); rc != 0 {
				return rc
			}
		}
		var landedOK []string
		for _, lb := range branches {
			if err := gitwt.LandOne(a.topicDir(lb)); err == nil {
				landedOK = append(landedOK, lb)
				landedSet[lb] = true
				continue
			} else {
				fmt.Fprintf(a.Stderr, "peer: %s\n", err.Error())
				if len(landedOK) > 0 {
					ts := brNow()
					for _, ldone := range landedOK {
						lddir := a.topicDir(ldone)
						_ = os.WriteFile(filepath.Join(lddir, "merged"), []byte(ts+"\n"), 0o644)
						_ = store.StateWrite(lddir, "merged", 0, "", fmt.Sprintf("已合入主仓（同批后续分支 %s 合入失败）", lb))
						brBoardAppend(a, brRootTopicOf(a, ldone), "merge-land", ldone, "merge",
							fmt.Sprintf("已合入主仓（同批后续分支 %s 冲突中止）", lb))
					}
					if strings.Contains(err.Error(), "合入主仓库会冲突") {
						fmt.Fprintf(a.Stderr, "peer: 多分支 --land 在 %s 处失败；此前已合入主仓的分支（%s）已补记 merged，%s 保留原 worktree 供解决冲突\n",
							lb, strings.Join(landedOK, " "), lb)
					}
				}
				return 1
			}
		}
		// Immediately stamp merged on all landed branches so even if a later archive/ask step fails,
		// git-landed branches are never left stuck as unmerged.
		stampLanded := func() {
			ts := brNow()
			for _, lb := range landedOK {
				lbdir := a.topicDir(lb)
				if !brFileExists(filepath.Join(lbdir, "merged")) {
					_ = os.WriteFile(filepath.Join(lbdir, "merged"), []byte(ts+"\n"), 0o644)
				}
				_ = store.StateWrite(lbdir, "merged", 0, "", "已合入主仓")
			}
		}
		defer func() {
			if len(landedOK) > 0 {
				stampLanded()
			}
		}()
	}

	// Single branch, non --digest, non --no-ask: keep the legacy single-branch merge message.
	if len(branches) == 1 && !digest && !noAsk {
		b := branches[0]
		if !brCheckTopic(a, b) {
			return 1
		}
		bdir := a.topicDir(b)
		if !brFileExists(filepath.Join(bdir, "parent")) {
			return brFail(a, "%s 不是分支（只能合并 fork 出来的话题）", b)
		}
		if !brFileExists(filepath.Join(bdir, "meta")) {
			return brFail(a, "分支 %s 还没跑成，没有可合并的结果", b)
		}
		if _, alive := brLockAlive(a, bdir); alive {
			return brFail(a, "分支 %s 还有轮次在进行，等它结束再合并", b)
		}
		if brFileExists(filepath.Join(bdir, "merged")) {
			return brFail(a, "分支 %s 已在 %s 合并过", b, brReadFileStripNL(filepath.Join(bdir, "merged")))
		}
		parent := brReadFileStripNL(filepath.Join(bdir, "parent"))
		if from != "" && parent != from {
			return brFail(a, "分支 %s 属于 %s，不属于 %s", b, parent, from)
		}
		if store.MetaGet(a.topicDir(parent), "session") != "anchor" {
			agent := store.MetaGet(bdir, "agent")
			ans := store.LastAnswer(bdir, agent)
			if strings.TrimSpace(ans) == "" {
				return brFail(a, "分支 %s 没有正常回答，没有可合并的结果", b)
			}
			notes := brReadStdinNotes(a)
			task := brReadFileStripNL(filepath.Join(bdir, "task"))
			msg := brSingleMergeMsg(b, agent, store.MetaGet(bdir, "session"), store.Turns(bdir), task, ans, notes, bdir)
			rc := a.runAsk(AskOpts{Topic: parent, Scope: scope, Wait: true, Model: model, Msg: msg})
			if rc != 0 {
				return rc
			}
			_ = os.WriteFile(filepath.Join(bdir, "merged"), []byte(brNow()+"\n"), 0o644)
			if cleanup {
				_ = gitwt.CleanupOne(bdir)
			}
			_ = store.StateWrite(bdir, "merged", 0, "", "")
			a.errf("[peer] 分支 %s 已合并回 %s", b, parent)
			return 0
		}
	}

	// Multi-branch batch merge / --digest / --no-ask (or anchor parent auto local archive).
	parent := ""
	notes := brReadStdinNotes(a)
	if digest && strings.TrimSpace(notes) == "" {
		return brFail(a, "merge --digest 需要从 stdin 传入提炼后的综合摘要")
	}
	hasValid := 0
	batchBody := ""
	summaryList := ""
	for _, b := range branches {
		if !brCheckTopic(a, b) {
			return 1
		}
		bdir := a.topicDir(b)
		if !brFileExists(filepath.Join(bdir, "parent")) {
			return brFail(a, "%s 不是分支（只能合并 fork/spawn 出来的话题）", b)
		}
		if _, alive := brLockAlive(a, bdir); alive {
			return brFail(a, "分支 %s 还有轮次在进行，等它结束再合并", b)
		}
		if brFileExists(filepath.Join(bdir, "merged")) {
			return brFail(a, "分支 %s 已在 %s 合并过", b, brReadFileStripNL(filepath.Join(bdir, "merged")))
		}
		p := brReadFileStripNL(filepath.Join(bdir, "parent"))
		if parent == "" {
			parent = p
		}
		if p != parent {
			return brFail(a, "不能一次合并不同主话题的分支：%s 与 %s", parent, p)
		}
		if from != "" && parent != from {
			return brFail(a, "分支 %s 属于 %s，不属于 %s", b, parent, from)
		}
		if brFileExists(filepath.Join(bdir, "meta")) {
			ag := store.MetaGet(bdir, "agent")
			ans := store.LastAnswer(bdir, ag)
			if strings.TrimSpace(ans) != "" {
				hasValid++
				if summaryList != "" {
					summaryList += ", "
				}
				summaryList += fmt.Sprintf("%s(%s)", b, ag)
				if !digest {
					task := brReadFileStripNL(filepath.Join(bdir, "task"))
					batchBody += fmt.Sprintf("\n### %s（%s，%d 轮）\n任务：%s\n\n结论：\n%s\n", b, ag, store.Turns(bdir), task, ans)
				}
			} else {
				if !digest && !landedSet[b] {
					return brFail(a, "分支 %s 没有正常回答，没有可合并的结果", b)
				}
				if landedSet[b] {
					hasValid++
				}
				if summaryList != "" {
					summaryList += ", "
				}
				if landedSet[b] {
					summaryList += fmt.Sprintf("%s(%s:代码已合入)", b, ag)
				} else {
					summaryList += fmt.Sprintf("%s(%s:未产出)", b, ag)
				}
			}
		} else {
			if !digest && !landedSet[b] {
				return brFail(a, "分支 %s 还没跑成，没有可合并的结果", b)
			}
			if landedSet[b] {
				hasValid++
			}
			if summaryList != "" {
				summaryList += ", "
			}
			if landedSet[b] {
				summaryList += fmt.Sprintf("%s(代码已合入)", b)
			} else {
				summaryList += fmt.Sprintf("%s(未建成会话)", b)
			}
		}
	}
	if hasValid == 0 {
		return brFail(a, "待合并分支均无有效回答，无法归档")
	}

	pdir := a.topicDir(parent)
	pSession := store.MetaGet(pdir, "session")
	mergeMsg := brBatchMergeMsg(len(branches), summaryList, batchBody, notes, digest)
	if noAsk || pSession == "anchor" {
		lockDir := filepath.Join(pdir, "lock")
		if !brWaitMutex(a, lockDir, "话题 "+parent) {
			return 3
		}
		a.LM.Hold(lockDir)
		_ = store.AppendTranscript(pdir, brPeerFrom()+"（汇总归档）", mergeMsg)
		_ = os.RemoveAll(lockDir)
		a.outf("已归档 %d 个分支回 %s", len(branches), parent)
	} else {
		rc := a.runAsk(AskOpts{Topic: parent, Scope: scope, Wait: true, Model: model, Msg: mergeMsg})
		if rc != 0 {
			return rc
		}
	}

	ts := brNow()
	for _, b := range branches {
		bdir := a.topicDir(b)
		_ = os.WriteFile(filepath.Join(bdir, "merged"), []byte(ts+"\n"), 0o644)
		if cleanup {
			_ = gitwt.CleanupOne(bdir)
		}
		_ = store.StateWrite(bdir, "merged", 0, "", "")
	}
	a.errf("[peer] 已合并 %d 个分支回 %s", len(branches), parent)
	return 0
}

func (a *App) brPrecheckLand(lb string) int {
	if !brCheckTopic(a, lb) {
		return 1
	}
	lbdir := a.topicDir(lb)
	if !brFileExists(filepath.Join(lbdir, "parent")) {
		return brFail(a, "%s 不是分支（只能合并 fork 出来的话题）", lb)
	}
	if _, alive := brLockAlive(a, lbdir); alive {
		return brFail(a, "分支 %s 还有轮次在进行，等它结束再合并", lb)
	}
	if brFileExists(filepath.Join(lbdir, "merged")) {
		return brFail(a, "分支 %s 已在 %s 合并过", lb, brReadFileStripNL(filepath.Join(lbdir, "merged")))
	}
	if brFileExists(filepath.Join(lbdir, "worktree")) && store.WtGet(lbdir, "cleaned") == "" {
		prePath := store.WtGet(lbdir, "path")
		preRepo := store.WtGet(lbdir, "repo")
		if !brIsDir(prePath) {
			return brFail(a, "分支 %s 的 worktree 目录不存在：%s", lb, prePath)
		}
		preStatus, _ := brGit(prePath, "status", "--porcelain")
		preDirty := brCountNonEmptyLines(preStatus)
		if preDirty != 0 {
			return brFail(a, "分支 %s 的 worktree（%s）还有 %d 个未提交文件；先用 ask %s 让它提交或清理后再 --land",
				lb, prePath, preDirty, lb)
		}
		mainStatus, _ := brGit(preRepo, "status", "--porcelain", "--untracked-files=no")
		preMainDirty := brCountNonEmptyLines(mainStatus)
		if preMainDirty != 0 {
			return brFail(a, "主仓库（%s）有 %d 个未提交的已跟踪改动；先清理主工作树再 --land", preRepo, preMainDirty)
		}
	}
	return 0
}

// ---------- drop ----------

func (a *App) cmdDrop(args []string) int {
	var targets []string
	force := false
	for i := 0; i < len(args); {
		arg := args[i]
		switch {
		case arg == "--force":
			force = true
			i++
		case strings.HasPrefix(arg, "--"):
			return brFail(a, "未知参数：%s", arg)
		default:
			targets = append(targets, arg)
			i++
		}
	}
	if len(targets) == 0 {
		return brFail(a, "drop 需要至少一个话题/分支名")
	}
	for _, b := range targets {
		if !brCheckTopic(a, b) {
			return 1
		}
		bdir := a.topicDir(b)
		if !brIsDir(bdir) {
			return brFail(a, "话题不存在：%s", b)
		}
		if _, alive := brLockAlive(a, bdir); alive {
			return brFail(a, "话题 %s 还有轮次在跑，等它结束再 drop", b)
		}
		if err := gitwt.DropCleanup(bdir, force); err != nil {
			return brFail(a, "%s", err.Error())
		}
		_ = os.WriteFile(filepath.Join(bdir, "closed"), []byte(brNow()+"\n"), 0o644)
		_ = store.StateWrite(bdir, "closed", 0, "", "")
		rDrop := brRootTopicOf(a, b)
		rdir := a.topicDir(rDrop)
		if brFileExists(filepath.Join(rdir, "board.db")) ||
			brFileExists(filepath.Join(rdir, "board.jsonl")) ||
			brFileExists(filepath.Join(bdir, "parent")) {
			brBoardAppend(a, rDrop, brPeerFrom(), b, "drop", "关闭话题 "+b)
		}
		a.errf("[peer] 已关闭话题 %s（完整记录保留于 %s/transcript.md）", b, bdir)
	}
	return 0
}

// ---------- wait ----------

func (a *App) cmdWait(args []string) int {
	var explicit []string
	scope := ""
	proj := false
	projDir := ""
	mode := "any"
	timeoutRaw := os.Getenv("PEER_TIMEOUT")
	if timeoutRaw == "" {
		timeoutRaw = "1800"
	}
	intervalRaw := os.Getenv("PEER_WAIT_POLL")
	if intervalRaw == "" {
		intervalRaw = "2"
	}

	for i := 0; i < len(args); {
		arg := args[i]
		switch arg {
		case "--scope":
			v, ok := brNeedVal(a, args, i)
			if !ok {
				return 1
			}
			scope = v
			proj = false
			i += 2
		case "--project":
			proj = true
			scope = ""
			if i+1 < len(args) && !strings.HasPrefix(args[i+1], "--") {
				projDir = args[i+1]
				i += 2
			} else {
				projDir = brPWD()
				i++
			}
		case "--any":
			mode = "any"
			i++
		case "--all":
			mode = "all"
			i++
		case "--timeout":
			v, ok := brNeedVal(a, args, i)
			if !ok {
				return 1
			}
			timeoutRaw = v
			i += 2
		case "--interval":
			v, ok := brNeedVal(a, args, i)
			if !ok {
				return 1
			}
			intervalRaw = v
			i += 2
		default:
			if strings.HasPrefix(arg, "--") {
				return brFail(a, "未知参数：%s", arg)
			}
			if !brCheckTopic(a, arg) {
				return 1
			}
			explicit = append(explicit, arg)
			i++
		}
	}

	if !brDigitsRe.MatchString(timeoutRaw) {
		return brFail(a, "--timeout 必须是非负整数：%s", timeoutRaw)
	}
	timeout, _ := strconv.Atoi(timeoutRaw)
	interval := 0.0
	if v, err := strconv.ParseFloat(intervalRaw, 64); err == nil {
		interval = v
	}

	projRoot := ""
	if proj {
		if !brCheckCWD(a, projDir) {
			return 1
		}
		projRoot = brGitMainTop(projDir)
	} else if scope == "" && len(explicit) == 0 {
		scope = brDetectedScope()
	}
	if scope != "" && !brCheckScope(a, scope) {
		return 1
	}

	var watched []string
	if len(explicit) > 0 {
		watched = append(watched, explicit...)
	} else {
		matches, _ := filepath.Glob(filepath.Join(a.Cfg.PeerHome, "topics", "*", "lock", "pid"))
		for _, lp := range matches {
			if !brFileExists(lp) {
				continue
			}
			d := filepath.Dir(filepath.Dir(lp))
			t := filepath.Base(d)
			if _, alive := brLockAlive(a, d); !alive {
				continue
			}
			if scope != "" {
				if !brLinesContain(a.Cfg.CurrentFile(scope, ".topics"), t) {
					continue
				}
			} else if projRoot != "" {
				tRepo := store.WtGet(d, "repo")
				cwd := store.ParseKV(filepath.Join(d, "lock", "info"))["cwd"]
				if cwd == "" {
					cwd = store.MetaGet(d, "cwd")
				}
				tProj := ""
				if tRepo != "" {
					tProj = brGitMainTop(tRepo)
				} else if cwd != "" {
					tProj = brGitMainTop(cwd)
				}
				if tProj != projRoot {
					continue
				}
			}
			watched = append(watched, t)
		}
	}

	if len(watched) == 0 {
		a.outf("（当前没有正在运行的轮次）")
		return 0
	}

	var runningInit, alreadyDone []string
	for _, t := range watched {
		if _, alive := brLockAlive(a, a.topicDir(t)); alive {
			runningInit = append(runningInit, t)
		} else {
			alreadyDone = append(alreadyDone, t)
		}
	}

	startS := time.Now().Unix()
	var finished, still []string
	timedOut := false
	if len(runningInit) > 0 {
		if mode == "any" && len(alreadyDone) > 0 {
			finished = append([]string{}, alreadyDone...)
			still = append([]string{}, runningInit...)
		} else {
			for {
				finished = append([]string{}, alreadyDone...)
				still = nil
				for _, t := range runningInit {
					if _, alive := brLockAlive(a, a.topicDir(t)); alive {
						still = append(still, t)
					} else {
						finished = append(finished, t)
					}
				}
				if mode == "any" && len(finished) > len(alreadyDone) {
					break
				}
				if mode == "all" && len(still) == 0 {
					break
				}
				nowS := time.Now().Unix()
				if nowS-startS >= int64(timeout) {
					timedOut = true
					break
				}
				if interval > 0 {
					time.Sleep(time.Duration(interval * float64(time.Second)))
				}
			}
		}
	} else {
		finished = append([]string{}, alreadyDone...)
	}

	needAttn := false
	for _, t := range finished {
		d := a.topicDir(t)
		stVal, lrcVal, sumVal := "waiting", 0, ""
		if st := store.StateRead(d); st != nil {
			if st.Status != "" {
				stVal = st.Status
			}
			lrcVal = st.LastRC
			sumVal = st.Summary
		}
		if stVal == "needs_you" {
			needAttn = true
		}
		wtDesc := ""
		if brFileExists(filepath.Join(d, "worktree")) && store.WtGet(d, "cleaned") == "" {
			wtP := store.WtGet(d, "path")
			wtBr := store.WtGet(d, "branch")
			wtR := store.WtGet(d, "repo")
			dirty := 0
			if brIsDir(wtP) {
				out, _ := brGit(wtP, "status", "--porcelain")
				dirty = brCountNonEmptyLines(out)
			}
			ahead := "0"
			if wtR != "" && wtBr != "" {
				ahead = brAheadCount(wtR, wtBr, "0")
			}
			wtDesc = fmt.Sprintf(" branch=%s ahead=%s dirty=%d", wtBr, ahead, dirty)
		}
		a.outf("[done] %s status=%s rc=%d turns=%d%s", t, stVal, lrcVal, store.Turns(d), wtDesc)
		if sumVal != "" {
			a.outf("  摘要：%s", sumVal)
		}
	}
	for _, t := range still {
		a.outf("[working] %s", t)
	}
	if timedOut {
		a.errf("peer: wait 超过 %s 秒，仍有 %d 个话题在运行", timeoutRaw, len(still))
		return 5
	}
	if needAttn {
		return 2
	}
	return 0
}

func brPWD() string {
	if wd, err := os.Getwd(); err == nil {
		return wd
	}
	return os.Getenv("PWD")
}

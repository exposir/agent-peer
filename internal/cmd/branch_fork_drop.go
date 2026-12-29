// [INPUT]: 依赖 internal/gitwt 工作树生命周期接口、internal/store 与同包 branch_common.go/runAsk
// [OUTPUT]: 提供 cmdFork（含深度上限门禁、父级原子编号锁防并发撞号、只读免同仓告警、继承/隔离 worktree 创建、含 RFC3339 created 的 fork_meta 落盘与异步分支派发）与 cmdDrop 分支清理
// [POS]: internal/cmd 的分支派生与丢弃命令层，负责创建子话题、校验层级深度并安全销毁分支
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package cmd

import (
	"fmt"
	"github.com/exposir/agent-peer/internal/gitwt"
	"github.com/exposir/agent-peer/internal/store"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

var forkSeqMuMap sync.Map

func forkSeqSem(lockDir string) chan struct{} {
	if existing, ok := forkSeqMuMap.Load(lockDir); ok {
		return existing.(chan struct{})
	}
	sem := make(chan struct{}, 1)
	actual, _ := forkSeqMuMap.LoadOrStore(lockDir, sem)
	return actual.(chan struct{})
}

// acquireForkSeqLock serializes .b<n> slot allocation and directory reservation
// under the same parent topic across goroutines and processes (~0.1ms hold time).
func acquireForkSeqLock(pdir string, stderr io.Writer) func() {
	lockDir := filepath.Join(pdir, ".fork-seq.lock")
	sem := forkSeqSem(lockDir)
	deadline := time.Now().Add(5 * time.Second)
	inProc := false
	for {
		select {
		case sem <- struct{}{}:
			inProc = true
		default:
		}
		if inProc || !time.Now().Before(deadline) {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	crossProc := false
	for {
		if store.TryMutex(lockDir, stderr) {
			crossProc = true
			break
		}
		if !time.Now().Before(deadline) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	return func() {
		if crossProc {
			_ = os.RemoveAll(lockDir)
		}
		if inProc {
			<-sem
		}
	}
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

	effReadonly := effectiveReadonly(readonly)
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
	} else if !effReadonly {
		brWarnSameRepo(a, scope, cwd)
	}

	topicsDir := filepath.Join(a.Cfg.PeerHome, "topics")
	_ = os.MkdirAll(topicsDir, 0o755)
	n := 1
	var b, bdir string
	for {
		unlockSeq := acquireForkSeqLock(pdir, a.Stderr)
		reserved := false
		for {
			for brBranchNumUsed(topicsDir, rootFrom, n) {
				n++
			}
			b = fmt.Sprintf("%s.b%d", rootFrom, n)
			if name != "" {
				b += "-" + name
			}
			bdir = a.topicDir(b)
			if err := os.Mkdir(bdir, 0o755); err == nil {
				reserved = true
				break
			}
			n++
		}
		unlockSeq()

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
		if reserved {
			_ = os.Remove(bdir)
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
	var forkMeta strings.Builder
	forkMode := "shared"
	if worktree {
		forkMode = "worktree"
	} else if effReadonly {
		forkMode = "readonly"
	}
	forkMeta.WriteString("mode=" + forkMode + "\n")
	if effReadonly {
		forkMeta.WriteString("readonly=1\n")
	}
	if inherit != "" && inherit != from {
		forkMeta.WriteString("inherit=" + ctxTopic + "\n")
	}
	forkMeta.WriteString("created=" + store.NowISO() + "\n")
	if err := store.AtomicWriteFile(filepath.Join(bdir, "fork_meta"), []byte(forkMeta.String()), 0o644); err != nil {
		fmt.Fprintf(os.Stderr, "[peer] 警告: 写入 fork_meta 失败: %v\n", err)
	}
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
		Readonly: effReadonly,
		Offline:  effectiveOffline(offline),
		Msg:      prompt,
		GoalHint: prompt,
	})
}

// brBranchNumUsed reports whether any existing topic already occupies
// <rootFrom>.b<n> or a named sibling <rootFrom>.b<n>-*, so named forks
// dispatched back-to-back advance to distinct .b<n> indices.
func brBranchNumUsed(topicsDir, rootFrom string, n int) bool {
	entries, err := os.ReadDir(topicsDir)
	if err != nil {
		return false
	}
	base := fmt.Sprintf("%s.b%d", rootFrom, n)
	for _, e := range entries {
		name := e.Name()
		if name == base || strings.HasPrefix(name, base+"-") {
			return true
		}
	}
	return false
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

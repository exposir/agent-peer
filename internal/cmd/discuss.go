// [INPUT]: 依赖 internal/board、internal/gitwt、internal/store、pkg/peercore/orchestrator、pkg/peercore/safety 与同包 multi_common.go、shards.go、discuss_graph.go、discuss_ops.go 及 discuss_async.go
// [OUTPUT]: 提供 mvRoleSpec、mvDiscussCtx、轮次提示词构造器与 cmdDiscuss 入口控制器（含声明式 DAG 混合沙盒、--each 模板扇出、硬外墙快照与 discuss_manifest 持久化）
// [POS]: internal/cmd 的黑板多角色协作编排入口，负责分支初始化、工作树隔离与同步/异步及运维子命令分发
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package cmd

import (
	"context"
	"fmt"
	"github.com/exposir/agent-peer/internal/adapter"
	"github.com/exposir/agent-peer/internal/board"
	"github.com/exposir/agent-peer/internal/gitwt"
	"github.com/exposir/agent-peer/internal/store"
	"github.com/exposir/agent-peer/pkg/peercore/orchestrator"
	"github.com/exposir/agent-peer/pkg/peercore/safety"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// ---------- discuss ----------

type mvRoleSpec struct {
	tag       string
	pinAg     string
	model     string
	sandbox   string // "", "readonly", "worktree", "shared"
	afterTags []string
	verifyCmd string
	body      string
	safeTag   string
	agent     string
}

type mvDiscussCtx struct {
	a              *App
	sigCtx         context.Context
	asyncDeadline  time.Time     // optional override for tests; defaults to start + optTimeout*optRounds
	minAsyncRemain time.Duration // minimum remaining wall time to start a new async turn
	from           string
	pdir           string
	cwd            string
	repoRoot       string
	baseRef        string
	baseSHA        string
	scope          string
	preamble       string
	contractSeq    int
	k              int
	optRounds      int
	optTimeout     int
	effParallel    int
	verifyCmd      string
	autoVerify     bool
	model          string
	readonly       bool
	offline        bool
	stripSecrets   bool
	skipSeed       bool
	steerNote      string
	mode           orchestrator.Mode
	topoOrder      []int
	branches       []mvDiscBranch
	protectedSnap  *safety.RefSnapshot
}

type mvDiscBranch struct {
	name        string
	dir         string
	cwd         string
	tag         string
	role        string
	agent       string
	model       string
	readonly    bool
	useWorktree bool
	verifyCmd   string
	afterTags   []string
	isLead      bool
	wtNote      string
}

type mvDiscussRun struct {
	waveLog        string
	convergedRound int
	convergedLabel string
	finalVerifyOut string
	finalVerifyRC  *int
}

const mvDiscussAutonomySystemPrompt = "你是共享黑板多智能体协作中的独立自治成员。本运行时显式覆盖个人 ~/.claude/CLAUDE.md 中面向单会话交互的保守习惯（不派生子代理、先问用户再改代码、paseo-progress）。\n" +
	"- 在你的工作区与超时边界内拥有完全自主权：直接基于代码与运行事实分析、验证、推进，无需反问用户。\n" +
	"- 充分发挥主观能动性：发现意外根因、盲区或更高杠杆方向时，主动用 `task add|split` 立项，或用 `post --reply-to` 带实证质疑并修正同伴结论。\n"

func mvDiscussToolBlock(wtNote, tag string, timeout int, verifyCmd string) string {
	note := wtNote
	if note == "" {
		note = fmt.Sprintf("共享目录写临时文件请用 `%s` 作前缀防撞车。", tag)
	}
	verifyLine := ""
	if verifyCmd != "" {
		verifyLine = fmt.Sprintf("- 硬验收门禁（不通过不予收敛）：`%s`", verifyCmd)
	}
	return fmt.Sprintf("- 共享看板（`PEER_BIN` / `PEER_ROOT_TOPIC` / `PEER_TOPIC` 已注入，无需传 `--topic`）：\n"+
		"  - 读：`bash \"$PEER_BIN\" read --compact --tail 30` / `bash \"$PEER_BIN\" read --seq N`\n"+
		"  - 写：`bash \"$PEER_BIN\" post --kind <类型> [--reply-to N] [--task T] <<'EOF' ... EOF`（目标完全达成时发 `--kind converge`）\n"+
		"  - 队内花名册与任务池：`bash \"$PEER_BIN\" peers` / `bash \"$PEER_BIN\" task list|add|claim|split|done|refute`\n"+
		"- 高能动性自治：不满足于机械打勾；发现意外根因、盲区或更高杠杆方向时，主动用 `task add|split` 立项，并用 `post --reply-to` 带实证质疑或修正同伴结论。\n"+
		"- %s\n"+
		"- 本轮硬超时 %d 秒；耗时子命令请设上限并提前把关键结果写入看板。\n"+
		"%s", note, timeout, verifyLine)
}

// mvDiscussRound1 builds the first-round prompt with the exact anchor topic name.
func mvDiscussRound1(idx, k, rounds int, from, b, tag, role, preamble, wtNote string, timeout int, verifyCmd string) string {
	var sb strings.Builder
	fmt.Fprintf(&sb, "[多路黑板协作 %d/%d · 第 1/%d 轮] 你是持久化成员 %s，与另外 %d 个独立 Agent 共享同一张 SQLite 看板（主话题：%s）。不要反问用户。\n\n", idx, k, rounds, b, k-1, from)
	fmt.Fprintf(&sb, "## 目标\n\n%s\n\n", preamble)
	fmt.Fprintf(&sb, "## 你的角色（%s）\n\n%s\n\n", tag, role)
	sb.WriteString("## 可用工具与物理边界\n\n")
	sb.WriteString(mvDiscussToolBlock(wtNote, tag, timeout, verifyCmd))
	sb.WriteString("\n")
	return sb.String()
}

func mvDiscussRoundN(round, rounds int, b, tag string, prevHead, curHead int, delta, taskSnap string, timeout int, verifyCmd string) string {
	verifySuffix := ""
	if verifyCmd != "" {
		verifySuffix = fmt.Sprintf("硬验收门禁：`%s`（通过且目标达成时发 `--kind converge`）。", verifyCmd)
	}
	var sb strings.Builder
	fmt.Fprintf(&sb, "[多路黑板协作 · 第 %d/%d 轮同步] 继续在持久化会话 %s（%s）中推进。以下为自 #%d 以来的新增看板动态（当前 head=#%d）与实时任务池；按需用 `bash \"$PEER_BIN\" read --seq N` 查看任意帖子全文。\n\n", round, rounds, b, tag, prevHead, curHead)
	fmt.Fprintf(&sb, "## 新增看板动态\n\n%s\n\n", delta)
	fmt.Fprintf(&sb, "## 当前任务池\n\n%s\n\n", taskSnap)
	fmt.Fprintf(&sb, "本轮硬超时 %d 秒；自主决定下一步推进、质疑、认领、拆分或接力，并将可复核结果写回看板。%s\n", timeout, verifySuffix)
	return sb.String()
}

func mvDiscussAsyncPromptText(iter, rounds int, hasSession bool, from, b, tag, role, preamble string, k int, task board.Task, upstreamCtx string, prevHead, curHead int, delta, taskSnap, wtNote string, remaining int, verifyCmd string) string {
	var sb strings.Builder
	fmt.Fprintf(&sb, "[多路黑板协作 · 异步任务池 第 %d/%d 轮] 你是持久化成员 %s（%s），已认领任务 T#%d：%s，与另外 %d 个独立 Agent 共享同一张 SQLite 看板（主话题：%s）。不要反问用户。\n\n", iter, rounds, b, tag, task.ID, task.Title, k-1, from)
	if !hasSession {
		fmt.Fprintf(&sb, "## 目标\n\n%s\n\n", preamble)
		fmt.Fprintf(&sb, "## 你的角色（%s）\n\n%s\n\n", tag, role)
	}
	if task.Body != "" {
		fmt.Fprintf(&sb, "## 当前认领任务 T#%d（%s）\n\n%s\n\n", task.ID, task.Title, task.Body)
	} else {
		fmt.Fprintf(&sb, "## 当前认领任务 T#%d（%s）\n\n", task.ID, task.Title)
	}
	if upstreamCtx != "" {
		fmt.Fprintf(&sb, "## 上游依赖产物\n\n%s\n\n", upstreamCtx)
	}
	if !hasSession {
		sb.WriteString("## 可用工具与物理边界\n\n")
		sb.WriteString(mvDiscussToolBlock(wtNote, tag, remaining, verifyCmd))
		sb.WriteString("- 完成任务后请调用 `bash \"$PEER_BIN\" task done|prove T#" + strconv.Itoa(task.ID) + "`；若未调用，协调方会自动记录进度。\n\n")
	} else {
		verifySuffix := ""
		if verifyCmd != "" {
			verifySuffix = fmt.Sprintf("；硬验收门禁：`%s`", verifyCmd)
		}
		fmt.Fprintf(&sb, "继续沿用当前持久化会话推进；本轮硬超时 %d 秒%s；完成后调用 `bash \"$PEER_BIN\" task done|prove T#%d`。\n\n", remaining, verifySuffix, task.ID)
	}
	fmt.Fprintf(&sb, "## 最新看板动态（自 #%d，当前 head=#%d）\n\n%s\n\n", prevHead, curHead, delta)
	fmt.Fprintf(&sb, "## 当前任务池\n\n%s\n", taskSnap)
	return sb.String()
}

func (a *App) cmdDiscuss(args []string) int {
	if len(args) > 0 {
		switch args[0] {
		case "retry-failed", "retry":
			return a.cmdDiscussRetryFailed(args[1:])
		case "steer", "resume":
			return a.cmdDiscussSteer(args[1:])
		case "peers":
			return a.cmdPeers(args[1:])
		}
	}
	singleAgent := ""
	optN := ""
	optRounds := "3"
	optParallel := ""
	optTimeout := strconv.Itoa(a.Cfg.DiscussTimeout)
	if a.Cfg.DiscussTimeout <= 0 {
		optTimeout = "600"
	}
	scope := store.DefaultScope()
	from, cwd, model, eachRaw := "", "", "", ""
	readonly, offline, useWorktree, baseRef, verifyCmd, asyncMode := false, false, false, "", "", false
	autoVerify, stripSecrets := false, false
	optMode := "swarm"

	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		norm, ok := mvNormAgent(a, args[0])
		if !ok {
			return 1
		}
		singleAgent = norm
		args = args[1:]
	}
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "-n", "--agents":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			optN = v
		case "--rounds":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			optRounds = v
		case "--parallel":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			optParallel = v
		case "--timeout":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			optTimeout = v
		case "--scope":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			scope = v
		case "--from":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			from = v
		case "--cwd":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			cwd = v
		case "--readonly":
			readonly = true
		case "--offline":
			offline = true
		case "--worktree":
			useWorktree = true
		case "--base":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			baseRef = v
		case "--verify":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			verifyCmd = v
		case "--auto-verify":
			autoVerify = true
		case "--strip-secrets":
			stripSecrets = true
		case "--each":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			eachRaw = v
		case "--model":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			model = v
		case "--async":
			asyncMode = true
		case "--mode":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			optMode = v
		default:
			if singleAgent == "" {
				if ag, err := store.NormalizeAgent(args[i]); err == nil {
					singleAgent = ag
					continue
				}
			}
			a.errf("peer: 未知参数：%s", args[i])
			return 1
		}
	}
	if err := mvCheckScope(scope); err != nil {
		a.errf("peer: %s", err)
		return 1
	}
	if optN != "" {
		if !mvIsDigits(optN) || func() bool { n, err := strconv.Atoi(optN); return err != nil || n < 2 || n > 100 }() {
			a.errf("peer: -n/--agents 必须是 2-100 的整数：%s", optN)
			return 1
		}
	}
	if !mvIsDigits(optRounds) || func() bool { n, err := strconv.Atoi(optRounds); return err != nil || n < 1 || n > 20 }() {
		a.errf("peer: --rounds 必须是 1-20 的整数：%s", optRounds)
		return 1
	}
	if optParallel != "" {
		if !mvIsDigits(optParallel) || func() bool { n, err := strconv.Atoi(optParallel); return err != nil || n < 1 }() {
			a.errf("peer: --parallel 必须是正整数：%s", optParallel)
			return 1
		}
	}
	if !mvIsDigits(optTimeout) || func() bool { n, err := strconv.Atoi(optTimeout); return err != nil || n < 10 }() {
		a.errf("peer: --timeout 必须是 ≥10 的整数：%s", optTimeout)
		return 1
	}
	if readonly && useWorktree {
		a.errf("peer: --readonly 与 --worktree 不能同时使用")
		return 1
	}
	orchMode, modeOK := orchestrator.ParseMode(optMode)
	if !modeOK {
		a.errf("peer: --mode 仅支持 swarm 或 team：%s", optMode)
		return 1
	}

	ag := singleAgent
	if ag == "" {
		var err error
		ag, err = adapter.DefaultAgentFor(a.Cfg)
		if err != nil {
			a.errf("peer: %s", err)
			return 1
		}
	}
	if !mvCheckCLI(a, ag) {
		return 1
	}
	rawIn := a.readAllStdin()
	if strings.TrimSpace(rawIn) == "" {
		a.errf("peer: 消息为空（从 stdin 传入，例如 heredoc）")
		return 1
	}
	if eachRaw != "" {
		expanded, eerr := mvExpandDiscussEach(rawIn, eachRaw)
		if eerr != nil {
			a.errf("peer: %s", eerr)
			return 1
		}
		rawIn = expanded
	}
	wantN := 0
	if optN != "" {
		wantN, _ = strconv.Atoi(optN)
	}
	roundsN, _ := strconv.Atoi(optRounds)
	timeoutN, _ := strconv.Atoi(optTimeout)
	preamble, roles, hasGraphAttrs, err := mvParseDiscussInput(rawIn, wantN)
	if err != nil {
		a.errf("peer: %s", err)
		return 1
	}
	leadIdx, topoOrder, err := mvValidateAndOrderGraph(roles, orchMode)
	if err != nil {
		a.errf("peer: %s", err)
		return 1
	}
	anyWorktree := useWorktree
	for i := range roles {
		if roles[i].pinAg != "" {
			norm, ok := mvNormAgent(a, roles[i].pinAg)
			if !ok {
				return 1
			}
			if !mvCheckCLI(a, norm) {
				return 1
			}
			roles[i].agent = norm
		} else {
			roles[i].agent = ag
		}
		if roles[i].sandbox == "worktree" {
			anyWorktree = true
		}
	}
	if baseRef != "" && !anyWorktree {
		a.errf("peer: --base 必须配合 --worktree 使用")
		return 1
	}
	// Automatically switch to event-driven peercore orchestrator when DAG edges,
	// per-node verify gates, --auto-verify, or --mode team are declared.
	if orchMode == orchestrator.ModeTeam || autoVerify || hasGraphAttrs {
		for _, r := range roles {
			if len(r.afterTags) > 0 || r.verifyCmd != "" || autoVerify || orchMode == orchestrator.ModeTeam {
				asyncMode = true
				break
			}
		}
	}
	k := len(roles)

	pdir := ""
	if from != "" {
		if err := mvCheckTopic(from); err != nil {
			a.errf("peer: %s", err)
			return 1
		}
		pdir = a.topicDir(from)
		if !mvFileExists(filepath.Join(pdir, "meta")) {
			a.errf("peer: 主话题不存在：%s", from)
			return 1
		}
		if parent := store.ReadTrim(filepath.Join(pdir, "parent")); parent != "" {
			a.errf("peer: %s 本身是分支，请传主话题：--from %s", from, parent)
			return 1
		}
		if cwd == "" {
			cwd = store.MetaGet(pdir, "cwd")
		}
	} else {
		base := "discuss-" + mvTimestampCompact()
		from = base
		idxT := 1
		for mvDirExists(a.topicDir(from)) {
			idxT++
			from = fmt.Sprintf("%s-%d", base, idxT)
		}
		pdir = a.topicDir(from)
		if cwd == "" {
			cwd, _ = os.Getwd()
		}
		if !mvCheckCWD(a, cwd) {
			return 1
		}
		_ = os.MkdirAll(filepath.Join(pdir, "raw"), 0o755)
		_ = store.MetaWrite(pdir, ag, "anchor", cwd)
		_ = store.AppendUniqueLine(a.Cfg.CurrentFile(scope, ".topics"), from)
		body := fmt.Sprintf("[多路黑板协作] 新建主话题 %s：%d 路 × 最多 %d 轮", from, k, roundsN)
		if preamble != "" {
			body += "\n\n" + preamble
		}
		_ = store.AppendTranscript(pdir, store.PeerFrom()+" → discuss", body)
	}
	if !mvCheckCWD(a, cwd) {
		return 1
	}

	repoRoot := ""
	baseSHA := ""
	var protSnap *safety.RefSnapshot
	if anyWorktree {
		repoRoot = store.GitMainTop(cwd)
		if repoRoot == "" {
			if real, rerr := filepath.EvalSymlinks(cwd); rerr == nil {
				repoRoot = real
			} else {
				repoRoot = cwd
			}
		}
		if repoRoot == "" {
			a.errf("peer: --worktree 要求目录在 git 仓库内：%s", cwd)
			return 1
		}
		if baseRef == "" {
			baseRef = "HEAD"
		}
		out, gerr := mvGit(repoRoot, "rev-parse", "--verify", baseRef+"^{commit}")
		baseSHA = strings.TrimSpace(out)
		if gerr != nil || baseSHA == "" {
			a.errf("peer: 无效基线引用：%s", baseRef)
			return 1
		}
		protSnap = safety.SnapshotProtectedRefs(repoRoot)
	}

	contractText := fmt.Sprintf("【多路黑板协作契约】%d 路持久化 Agent × 最多 %d 轮。", k, roundsN)
	if verifyCmd != "" {
		contractText += "验证命令：" + verifyCmd
	}
	contractText += "\n" + preamble
	contractSeq := mvBoardAppend(a, from, store.PeerFrom(), from, "contract", contractText)
	_ = store.StateWrite(pdir, "waiting", 0, preamble, fmt.Sprintf("多路黑板协作启动：%d 路 × %d 轮", k, roundsN))

	branches := make([]mvDiscBranch, 0, k)
	round1Prompts := make([]string, k)
	n := 1
	for i, role := range roles {
		var b string
		for {
			b = fmt.Sprintf("%s.b%d-%s", from, n, role.safeTag)
			if !mvDirExists(a.topicDir(b)) {
				break
			}
			n++
		}
		n++
		bdir := a.topicDir(b)
		_ = os.MkdirAll(bdir, 0o755)
		_ = os.WriteFile(filepath.Join(bdir, "parent"), []byte(from+"\n"), 0o644)
		_ = os.WriteFile(filepath.Join(bdir, "task"), []byte(role.body+"\n"), 0o644)
		nodeReadonly := readonly || os.Getenv("PEER_READONLY") != ""
		nodeWorktree := useWorktree
		switch role.sandbox {
		case "readonly":
			nodeReadonly = true
			nodeWorktree = false
		case "worktree":
			nodeReadonly = false
			nodeWorktree = true
		case "shared":
			nodeReadonly = false
			nodeWorktree = false
		}
		forkMode := "shared"
		if nodeWorktree {
			forkMode = "worktree"
		} else if nodeReadonly {
			forkMode = "readonly"
		}
		var fm strings.Builder
		fm.WriteString("mode=" + forkMode + "\n")
		if nodeReadonly {
			fm.WriteString("readonly=1\n")
		}
		fm.WriteString("created=" + store.NowISO() + "\n")
		_ = store.AtomicWriteFile(filepath.Join(bdir, "fork_meta"), []byte(fm.String()), 0o644)
		mvAppendLine(filepath.Join(pdir, "branches"), b)
		bcwd := cwd
		wtNote := ""
		if nodeWorktree {
			wtPath := filepath.Join(a.Cfg.WorktreesDir(), gitwt.RepoSlug(repoRoot), b)
			wtBranch := "peer/" + b
			wi := 1
			for mvGitOK(repoRoot, "show-ref", "--verify", "--quiet", "refs/heads/"+wtBranch) {
				wi++
				wtBranch = fmt.Sprintf("peer/%s-%d", b, wi)
			}
			_ = os.MkdirAll(filepath.Dir(wtPath), 0o755)
			if _, gerr := mvGit(repoRoot, "worktree", "add", "-b", wtBranch, wtPath, baseSHA); gerr != nil {
				a.errf("peer: 创建 worktree 失败：%s", wtPath)
				return 1
			}
			content := fmt.Sprintf("path=%s\nbranch=%s\nrepo=%s\nbase_ref=%s\nbase_sha=%s\n", wtPath, wtBranch, repoRoot, baseRef, baseSHA)
			_ = os.WriteFile(filepath.Join(bdir, "worktree"), []byte(content), 0o644)
			bcwd = wtPath
			wtNote = fmt.Sprintf("你的独立 git worktree 位于 %s（分支 %s），改动请直接 commit 到该分支。", wtPath, wtBranch)
		}
		nodeModel := role.model
		if nodeModel == "" && role.agent == ag {
			nodeModel = model
		}
		// Keep br.verifyCmd strictly scoped to explicit per-node verify:"..." gates;
		// global --verify is enforced once at session convergence in runSync/runAsync.
		nodeVerify := role.verifyCmd
		promptVerify := nodeVerify
		if promptVerify == "" {
			promptVerify = verifyCmd
		}
		branches = append(branches, mvDiscBranch{
			name:        b,
			dir:         bdir,
			cwd:         bcwd,
			tag:         role.safeTag,
			role:        role.body,
			agent:       role.agent,
			model:       nodeModel,
			readonly:    nodeReadonly,
			useWorktree: nodeWorktree,
			verifyCmd:   nodeVerify,
			afterTags:   role.afterTags,
			isLead:      i == leadIdx,
			wtNote:      wtNote,
		})
		round1Prompts[i] = mvDiscussRound1(i+1, k, roundsN, from, b, role.safeTag, role.body, preamble, wtNote, timeoutN, promptVerify)
		mvBoardAppend(a, from, store.PeerFrom(), b, "fork", role.body)
	}

	effParallel := 0
	if optParallel != "" {
		effParallel, _ = strconv.Atoi(optParallel)
	} else {
		effParallel = a.Cfg.MaxParallel
		if effParallel < k {
			effParallel = k
		}
	}
	if effParallel < 1 {
		effParallel = 1
	}
	a.errf("[peer] discuss 启动：主话题=%s 共 %d 路 × 最多 %d 轮（agent=%s，并发上限=%d，单轮超时=%ss）", from, k, roundsN, ag, effParallel, optTimeout)

	branchDirs := make([]string, len(branches))
	for i := range branches {
		branchDirs[i] = branches[i].dir
	}
	sigCtx, stopTrap := mvSignalContext(a, func() []string { return branchDirs })
	defer stopTrap()

	ctx := &mvDiscussCtx{
		a:             a,
		sigCtx:        sigCtx,
		from:          from,
		pdir:          pdir,
		cwd:           cwd,
		repoRoot:      repoRoot,
		baseRef:       baseRef,
		baseSHA:       baseSHA,
		scope:         scope,
		preamble:      preamble,
		contractSeq:   contractSeq,
		k:             k,
		optRounds:     roundsN,
		optTimeout:    timeoutN,
		effParallel:   effParallel,
		verifyCmd:     verifyCmd,
		autoVerify:    autoVerify,
		model:         model,
		readonly:      readonly || os.Getenv("PEER_READONLY") != "",
		offline:       offline || os.Getenv("PEER_OFFLINE") != "",
		stripSecrets:  stripSecrets || os.Getenv("PEER_STRIP_SECRETS") != "",
		mode:          orchMode,
		topoOrder:     topoOrder,
		branches:      branches,
		protectedSnap: protSnap,
	}
	_ = mvSaveDiscussManifest(ctx, 1, "")
	var run mvDiscussRun
	if asyncMode {
		run = ctx.runAsync()
	} else {
		run = ctx.runSync(contractSeq, round1Prompts)
	}
	interrupted := sigCtx.Err() != nil
	stopTrap()
	if interrupted {
		return 143
	}
	return ctx.finish(run)
}

// [INPUT]: 依赖 internal/board、internal/gitwt、internal/store、pkg/peercore/orchestrator、pkg/peercore/safety 与同包 discuss.go、discuss_graph.go、discuss_async.go
// [OUTPUT]: 提供 discuss_manifest.json 持久化读写、cmdPeers 队内实时花名册、cmdDiscussRetryFailed 失败分片断点补跑与 cmdDiscussSteer 整图续波追问
// [POS]: internal/cmd 的多智能体协作运行时运维与多波次续跑层，让已完成或局部失败的 discuss DAG 支持原地观测、断点补跑与整图追问
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package cmd

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/exposir/agent-peer/internal/board"
	"github.com/exposir/agent-peer/internal/gitwt"
	"github.com/exposir/agent-peer/internal/store"
	"github.com/exposir/agent-peer/pkg/peercore/orchestrator"
	"github.com/exposir/agent-peer/pkg/peercore/safety"
)

const discussManifestFile = "discuss_manifest.json"

type mvDiscussManifest struct {
	Version      int                `json:"version"`
	RootTopic    string             `json:"root_topic"`
	Mode         string             `json:"mode"`
	CWD          string             `json:"cwd"`
	RepoRoot     string             `json:"repo_root,omitempty"`
	BaseRef      string             `json:"base_ref,omitempty"`
	BaseSHA      string             `json:"base_sha,omitempty"`
	Scope        string             `json:"scope"`
	Preamble     string             `json:"preamble"`
	Rounds       int                `json:"rounds"`
	Timeout      int                `json:"timeout"`
	Parallel     int                `json:"parallel"`
	VerifyCmd    string             `json:"verify_cmd,omitempty"`
	AutoVerify   bool               `json:"auto_verify,omitempty"`
	Readonly     bool               `json:"readonly,omitempty"`
	Offline      bool               `json:"offline,omitempty"`
	StripSecrets bool               `json:"strip_secrets,omitempty"`
	ContractSeq  int                `json:"contract_seq"`
	Wave         int                `json:"wave"`
	CreatedAt    string             `json:"created_at"`
	UpdatedAt    string             `json:"updated_at"`
	Branches     []mvManifestBranch `json:"branches"`
}

type mvManifestBranch struct {
	Name        string   `json:"name"`
	Tag         string   `json:"tag"`
	Role        string   `json:"role"`
	Agent       string   `json:"agent"`
	Model       string   `json:"model,omitempty"`
	CWD         string   `json:"cwd"`
	Readonly    bool     `json:"readonly,omitempty"`
	UseWorktree bool     `json:"use_worktree,omitempty"`
	VerifyCmd   string   `json:"verify_cmd,omitempty"`
	AfterTags   []string `json:"after_tags,omitempty"`
	IsLead      bool     `json:"is_lead,omitempty"`
	WTNote      string   `json:"wt_note,omitempty"`
}

func mvSaveDiscussManifest(c *mvDiscussCtx, wave int, createdAt string) error {
	now := store.NowISO()
	if createdAt == "" {
		createdAt = now
	}
	if wave < 1 {
		wave = 1
	}
	m := mvDiscussManifest{
		Version:      1,
		RootTopic:    c.from,
		Mode:         string(c.mode),
		CWD:          c.cwd,
		RepoRoot:     c.repoRoot,
		BaseRef:      c.baseRef,
		BaseSHA:      c.baseSHA,
		Scope:        c.scope,
		Preamble:     c.preamble,
		Rounds:       c.optRounds,
		Timeout:      c.optTimeout,
		Parallel:     c.effParallel,
		VerifyCmd:    c.verifyCmd,
		AutoVerify:   c.autoVerify,
		Readonly:     c.readonly,
		Offline:      c.offline,
		StripSecrets: c.stripSecrets,
		ContractSeq:  c.contractSeq,
		Wave:         wave,
		CreatedAt:    createdAt,
		UpdatedAt:    now,
		Branches:     make([]mvManifestBranch, 0, len(c.branches)),
	}
	for _, br := range c.branches {
		m.Branches = append(m.Branches, mvManifestBranch{
			Name:        br.name,
			Tag:         br.tag,
			Role:        br.role,
			Agent:       br.agent,
			Model:       br.model,
			CWD:         br.cwd,
			Readonly:    br.readonly,
			UseWorktree: br.useWorktree,
			VerifyCmd:   br.verifyCmd,
			AfterTags:   append([]string(nil), br.afterTags...),
			IsLead:      br.isLead,
			WTNote:      br.wtNote,
		})
	}
	b, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	b = append(b, '\n')
	return store.AtomicWriteFile(filepath.Join(c.pdir, discussManifestFile), b, 0o644)
}

func mvLoadDiscussManifest(pdir string) (*mvDiscussManifest, error) {
	b, err := os.ReadFile(filepath.Join(pdir, discussManifestFile))
	if err != nil {
		return nil, err
	}
	var m mvDiscussManifest
	if err := json.Unmarshal(b, &m); err != nil {
		return nil, fmt.Errorf("解析 %s 失败：%w", discussManifestFile, err)
	}
	if len(m.Branches) == 0 {
		return nil, fmt.Errorf("%s 中没有分支记录", discussManifestFile)
	}
	return &m, nil
}

func mvResolveRootTopicArg(a *App, explicit, scope string) (string, error) {
	raw := strings.TrimSpace(explicit)
	if raw == "" {
		raw = strings.TrimSpace(os.Getenv("PEER_ROOT_TOPIC"))
	}
	if raw == "" {
		raw = strings.TrimSpace(os.Getenv("PEER_TOPIC"))
	}
	if raw == "" {
		topics := store.ReadLines(a.Cfg.CurrentFile(scope, ".topics"))
		for i := len(topics) - 1; i >= 0; i-- {
			t := strings.TrimSpace(topics[i])
			if t == "" {
				continue
			}
			td := a.topicDir(t)
			if mvFileExists(filepath.Join(td, discussManifestFile)) || mvFileExists(filepath.Join(td, "branches")) {
				raw = t
				break
			}
		}
	}
	if raw == "" {
		if ag := a.readLastAgent(scope); ag != "" {
			raw = a.readCurrent(scope, ag)
		}
	}
	if raw == "" {
		return "", fmt.Errorf("无法自动定位主话题，请显式传入 <主话题名>")
	}
	if err := mvCheckTopic(raw); err != nil {
		return "", err
	}
	root := a.Cfg.RootTopicOf(raw)
	if !mvDirExists(a.topicDir(root)) {
		return "", fmt.Errorf("主话题不存在：%s", root)
	}
	return root, nil
}

type peerRosterEntry struct {
	Tag          string `json:"tag"`
	Branch       string `json:"branch"`
	Role         string `json:"role"`
	Agent        string `json:"agent"`
	Model        string `json:"model,omitempty"`
	Sandbox      string `json:"sandbox"`
	Status       string `json:"status"`
	Turns        int    `json:"turns"`
	WorkingTask  string `json:"working_task,omitempty"`
	ProvedTasks  int    `json:"proved_tasks"`
	OpenTasks    int    `json:"open_tasks"`
	RefutedTasks int    `json:"refuted_tasks"`
	Worktree     string `json:"worktree,omitempty"`
}

func (a *App) cmdPeers(args []string) int {
	scope := defaultHostScope()
	rootArg := ""
	asJSON := false
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--scope":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			scope = v
		case "--json":
			asJSON = true
		default:
			if strings.HasPrefix(args[i], "-") {
				a.errf("peer: 未知参数：%s", args[i])
				return 1
			}
			if rootArg != "" {
				a.errf("peer: peers 最多接受一个主话题参数：%s", args[i])
				return 1
			}
			rootArg = args[i]
		}
	}
	if err := mvCheckScope(scope); err != nil {
		a.errf("peer: %s", err)
		return 1
	}
	root, err := mvResolveRootTopicArg(a, rootArg, scope)
	if err != nil {
		a.errf("peer: %s", err)
		return 1
	}
	pdir := a.topicDir(root)

	_, allTasks, _ := board.TaskList(pdir, "", nil, "")
	workingByOwner := make(map[string]string)
	provedByTag := make(map[string]int)
	openByTag := make(map[string]int)
	refutedByTag := make(map[string]int)
	for _, t := range allTasks {
		if t.Status == "claimed" && t.Owner != "" {
			workingByOwner[t.Owner] = fmt.Sprintf("T#%d:%s", t.ID, mvCapRunes(t.Title, 36))
		}
		key := strings.ToLower(strings.TrimSpace(t.Assignee))
		if key == "" {
			key = strings.ToLower(strings.TrimSpace(t.Owner))
		}
		switch t.Status {
		case "proved":
			provedByTag[key]++
		case "open":
			openByTag[key]++
		case "refuted":
			refutedByTag[key]++
		}
	}

	var entries []peerRosterEntry
	if m, merr := mvLoadDiscussManifest(pdir); merr == nil {
		for _, br := range m.Branches {
			entries = append(entries, a.buildRosterEntry(br.Name, br.Tag, br.Agent, br.Model, br.IsLead, br.Readonly, br.UseWorktree, workingByOwner, provedByTag, openByTag, refutedByTag))
		}
	} else {
		seen := make(map[string]bool)
		for _, b := range store.ReadLines(filepath.Join(pdir, "branches")) {
			b = strings.TrimSpace(b)
			if b == "" || seen[b] {
				continue
			}
			seen[b] = true
			bdir := a.topicDir(b)
			ag := store.MetaGet(bdir, "agent")
			tag := b
			if idx := strings.LastIndex(b, ".b"); idx >= 0 {
				part := b[idx+2:]
				if dash := strings.IndexByte(part, '-'); dash >= 0 && dash+1 < len(part) {
					tag = part[dash+1:]
				}
			}
			fmMode := readKVFirstValue(filepath.Join(bdir, "fork_meta"), "mode")
			ro := fmMode == "readonly" || mvFileExists(filepath.Join(bdir, "readonly"))
			wt := fmMode == "worktree" || mvFileExists(filepath.Join(bdir, "worktree"))
			entries = append(entries, a.buildRosterEntry(b, tag, ag, "", false, ro, wt, workingByOwner, provedByTag, openByTag, refutedByTag))
		}
	}

	if asJSON {
		b, _ := json.MarshalIndent(map[string]any{
			"root_topic": root,
			"peers":      entries,
		}, "", "  ")
		a.outf("%s", string(b))
		return 0
	}
	if len(entries) == 0 {
		a.outf("主话题 %s 暂无分支成员。", root)
		return 0
	}
	a.outf("# Peers：主话题=%s（共 %d 路）", root, len(entries))
	for _, e := range entries {
		extra := ""
		if e.WorkingTask != "" {
			extra += " working=" + e.WorkingTask
		}
		if e.ProvedTasks+e.OpenTasks+e.RefutedTasks > 0 {
			extra += fmt.Sprintf(" tasks=%d/%d", e.ProvedTasks, e.ProvedTasks+e.OpenTasks+e.RefutedTasks)
			if e.RefutedTasks > 0 {
				extra += fmt.Sprintf("(refuted=%d)", e.RefutedTasks)
			}
		}
		if e.Worktree != "" {
			extra += " wt=" + e.Worktree
		}
		a.outf("%-14s %-4s %-8s %-8s %-9s turns=%-2d branch=%s%s",
			"@"+e.Tag, e.Role, e.Agent, e.Sandbox, e.Status, e.Turns, e.Branch, extra)
	}
	return 0
}

func (a *App) buildRosterEntry(branch, tag, ag, model string, isLead, readonly, useWorktree bool,
	workingByOwner map[string]string, provedByTag, openByTag, refutedByTag map[string]int) peerRosterEntry {
	bdir := a.topicDir(branch)
	if ag == "" {
		ag = store.MetaGet(bdir, "agent")
	}
	sandbox := "shared"
	if useWorktree {
		sandbox = "worktree"
	} else if readonly {
		sandbox = "readonly"
	}
	role := "peer"
	if isLead {
		role = "lead"
	}
	status := "idle"
	if mvDirExists(filepath.Join(bdir, "lock")) {
		status = "running"
	} else if st := store.StateRead(bdir); st != nil && st.Status != "" {
		status = st.Status
	} else if mvFileExists(filepath.Join(bdir, "closed")) {
		status = "closed"
	}
	wtPath := ""
	if wt := gitwt.ReadInfo(bdir); wt.Path != "" && wt.Cleaned == "" {
		wtPath = wt.Path
	}
	key := strings.ToLower(tag)
	bkey := strings.ToLower(branch)
	return peerRosterEntry{
		Tag:          tag,
		Branch:       branch,
		Role:         role,
		Agent:        ag,
		Model:        model,
		Sandbox:      sandbox,
		Status:       status,
		Turns:        store.Turns(bdir),
		WorkingTask:  workingByOwner[branch],
		ProvedTasks:  provedByTag[key] + provedByTag[bkey],
		OpenTasks:    openByTag[key] + openByTag[bkey],
		RefutedTasks: refutedByTag[key] + refutedByTag[bkey],
		Worktree:     wtPath,
	}
}

func mvBuildCtxFromManifest(a *App, m *mvDiscussManifest, roundsOverride, parallelOverride, timeoutOverride int) (*mvDiscussCtx, error) {
	pdir := a.topicDir(m.RootTopic)
	mode, ok := orchestrator.ParseMode(m.Mode)
	if !ok {
		mode = orchestrator.ModeSwarm
	}
	rounds := m.Rounds
	if roundsOverride > 0 {
		rounds = roundsOverride
	}
	if rounds <= 0 {
		rounds = 3
	}
	parallel := m.Parallel
	if parallelOverride > 0 {
		parallel = parallelOverride
	}
	if parallel <= 0 {
		parallel = max(1, len(m.Branches))
	}
	timeout := m.Timeout
	if timeoutOverride > 0 {
		timeout = timeoutOverride
	}
	if timeout <= 0 {
		timeout = 600
	}

	branches := make([]mvDiscBranch, 0, len(m.Branches))
	anyWorktree := false
	for _, mb := range m.Branches {
		if mb.Agent != "" && !mvCheckCLI(a, mb.Agent) {
			return nil, fmt.Errorf("agent %s 不可用", mb.Agent)
		}
		bdir := a.topicDir(mb.Name)
		_ = os.MkdirAll(bdir, 0o755)
		if mb.UseWorktree {
			anyWorktree = true
		}
		branches = append(branches, mvDiscBranch{
			name:        mb.Name,
			dir:         bdir,
			cwd:         mb.CWD,
			tag:         mb.Tag,
			role:        mb.Role,
			agent:       mb.Agent,
			model:       mb.Model,
			readonly:    mb.Readonly,
			useWorktree: mb.UseWorktree,
			verifyCmd:   mb.VerifyCmd,
			afterTags:   append([]string(nil), mb.AfterTags...),
			isLead:      mb.IsLead,
			wtNote:      mb.WTNote,
		})
	}

	roles := make([]mvRoleSpec, len(branches))
	for i, br := range branches {
		roles[i] = mvRoleSpec{
			tag:       br.tag,
			safeTag:   br.tag,
			afterTags: br.afterTags,
		}
	}
	_, topoOrder, _ := mvValidateAndOrderGraph(roles, mode)

	var protSnap *safety.RefSnapshot
	if anyWorktree && m.RepoRoot != "" {
		protSnap = safety.SnapshotProtectedRefs(m.RepoRoot)
	}

	return &mvDiscussCtx{
		a:             a,
		from:          m.RootTopic,
		pdir:          pdir,
		cwd:           m.CWD,
		repoRoot:      m.RepoRoot,
		baseRef:       m.BaseRef,
		baseSHA:       m.BaseSHA,
		scope:         m.Scope,
		preamble:      m.Preamble,
		contractSeq:   m.ContractSeq,
		k:             len(branches),
		optRounds:     rounds,
		optTimeout:    timeout,
		effParallel:   parallel,
		verifyCmd:     m.VerifyCmd,
		autoVerify:    m.AutoVerify,
		readonly:      m.Readonly,
		offline:       m.Offline,
		stripSecrets:  m.StripSecrets || os.Getenv("PEER_STRIP_SECRETS") != "",
		mode:          mode,
		topoOrder:     topoOrder,
		branches:      branches,
		protectedSnap: protSnap,
	}, nil
}

func (a *App) cmdDiscussRetryFailed(args []string) int {
	scope := defaultHostScope()
	rootArg := ""
	roundsN, parallelN, timeoutN := 0, 0, 0
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--scope":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			scope = v
		case "--rounds":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			n, err := strconv.Atoi(v)
			if err != nil || n < 1 || n > 20 {
				a.errf("peer: --rounds 必须是 1-20 的整数：%s", v)
				return 1
			}
			roundsN = n
		case "--parallel":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			n, err := strconv.Atoi(v)
			if err != nil || n < 1 {
				a.errf("peer: --parallel 必须是正整数：%s", v)
				return 1
			}
			parallelN = n
		case "--timeout":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			n, err := strconv.Atoi(v)
			if err != nil || n < 10 {
				a.errf("peer: --timeout 必须是 ≥10 的整数：%s", v)
				return 1
			}
			timeoutN = n
		default:
			if strings.HasPrefix(args[i], "-") {
				a.errf("peer: 未知参数：%s", args[i])
				return 1
			}
			if rootArg != "" {
				a.errf("peer: retry-failed 最多接受一个主话题参数：%s", args[i])
				return 1
			}
			rootArg = args[i]
		}
	}
	root, err := mvResolveRootTopicArg(a, rootArg, scope)
	if err != nil {
		a.errf("peer: %s", err)
		return 1
	}
	pdir := a.topicDir(root)
	m, err := mvLoadDiscussManifest(pdir)
	if err != nil {
		a.errf("peer: %s 缺少 discuss_manifest.json，无法断点补跑：%v", root, err)
		return 1
	}
	ctx, err := mvBuildCtxFromManifest(a, m, roundsN, parallelN, timeoutN)
	if err != nil {
		a.errf("peer: %s", err)
		return 1
	}

	_, tasks, err := board.TaskList(pdir, "", nil, "")
	if err != nil {
		a.errf("peer: 读取任务池失败：%v", err)
		return 1
	}
	reopened := 0
	openRemain := 0
	for _, t := range tasks {
		switch t.Status {
		case "refuted":
			if _, uerr := board.TaskUpdate(pdir, t.ID, "open", "", "断点补跑：从 refuted 重新开放", root, ctx.cwd); uerr == nil {
				reopened++
				openRemain++
			}
		case "claimed":
			if t.Owner == "" || !mvDirExists(filepath.Join(a.topicDir(t.Owner), "lock")) {
				if _, uerr := board.TaskUpdate(pdir, t.ID, "open", "", "断点补跑：回收僵死 claimed 任务", root, ctx.cwd); uerr == nil {
					reopened++
					openRemain++
				}
			}
		case "open":
			openRemain++
		}
	}

	st, _ := board.GetStats(pdir, m.ContractSeq)
	needLead := ctx.mode == orchestrator.ModeTeam && !st.Converged
	if openRemain == 0 && !needLead {
		a.outf("[peer] discuss %s 全部任务已完成且已收敛，无需断点补跑。", root)
		return 0
	}

	nextWave := m.Wave + 1
	retryNote := fmt.Sprintf("【断点补跑 Wave %d】重新开放 %d 项失败/中断任务，当前待执行 %d 项（已 proved 任务保持不变）。", nextWave, reopened, openRemain)
	ctx.contractSeq = mvBoardAppend(a, root, store.PeerFrom(), root, "contract", retryNote)
	ctx.skipSeed = true
	_ = mvSaveDiscussManifest(ctx, nextWave, m.CreatedAt)

	branchDirs := make([]string, len(ctx.branches))
	for i := range ctx.branches {
		branchDirs[i] = ctx.branches[i].dir
	}
	sigCtx, stopTrap := mvSignalContext(a, func() []string { return branchDirs })
	defer stopTrap()
	ctx.sigCtx = sigCtx

	a.errf("[peer] discuss retry-failed 启动：主话题=%s Wave=%d 重开=%d 待跑=%d", root, nextWave, reopened, openRemain)
	run := ctx.runAsync()
	interrupted := sigCtx.Err() != nil
	stopTrap()
	if interrupted {
		return 143
	}
	return ctx.finish(run)
}

func (a *App) cmdDiscussSteer(args []string) int {
	scope := defaultHostScope()
	rootArg := ""
	onlyRaw := ""
	roundsN, parallelN, timeoutN := 0, 0, 0
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--scope":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			scope = v
		case "--only":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			onlyRaw = v
		case "--rounds":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			n, err := strconv.Atoi(v)
			if err != nil || n < 1 || n > 20 {
				a.errf("peer: --rounds 必须是 1-20 的整数：%s", v)
				return 1
			}
			roundsN = n
		case "--parallel":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			n, err := strconv.Atoi(v)
			if err != nil || n < 1 {
				a.errf("peer: --parallel 必须是正整数：%s", v)
				return 1
			}
			parallelN = n
		case "--timeout":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			n, err := strconv.Atoi(v)
			if err != nil || n < 10 {
				a.errf("peer: --timeout 必须是 ≥10 的整数：%s", v)
				return 1
			}
			timeoutN = n
		default:
			if strings.HasPrefix(args[i], "-") {
				a.errf("peer: 未知参数：%s", args[i])
				return 1
			}
			if rootArg != "" {
				a.errf("peer: steer 最多接受一个主话题参数：%s", args[i])
				return 1
			}
			rootArg = args[i]
		}
	}
	msg := strings.TrimSpace(a.readAllStdin())
	if msg == "" {
		a.errf("peer: steer 追问消息为空（从 stdin 传入，例如 heredoc）")
		return 1
	}
	root, err := mvResolveRootTopicArg(a, rootArg, scope)
	if err != nil {
		a.errf("peer: %s", err)
		return 1
	}
	pdir := a.topicDir(root)
	m, err := mvLoadDiscussManifest(pdir)
	if err != nil {
		a.errf("peer: %s 缺少 discuss_manifest.json，无法整图追问：%v", root, err)
		return 1
	}
	ctx, err := mvBuildCtxFromManifest(a, m, roundsN, parallelN, timeoutN)
	if err != nil {
		a.errf("peer: %s", err)
		return 1
	}

	var onlyTags map[string]bool
	if strings.TrimSpace(onlyRaw) != "" {
		onlyTags = make(map[string]bool)
		known := make(map[string]bool, len(ctx.branches))
		for _, br := range ctx.branches {
			known[strings.ToLower(br.tag)] = true
		}
		for _, rawTag := range strings.Split(onlyRaw, ",") {
			t := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(strings.TrimPrefix(rawTag, "@@"), "@")))
			if t == "" {
				continue
			}
			if !known[t] {
				var avail []string
				for k := range known {
					avail = append(avail, "@"+k)
				}
				sort.Strings(avail)
				a.errf("peer: --only 角色不存在：@%s（可选：%s）", t, strings.Join(avail, ", "))
				return 1
			}
			onlyTags[t] = true
		}
	}

	nextWave := m.Wave + 1
	steerHeader := fmt.Sprintf("【整图追问续波 Wave %d】\n%s", nextWave, msg)
	ctx.contractSeq = mvBoardAppend(a, root, store.PeerFrom(), root, "steer", steerHeader)
	// Keep original m.Preamble intact in discuss_manifest.json; pass only this wave's directive
	// via steerNote and seeded wave tasks so multi-wave steer never snowballs prompt context.
	ctx.steerNote = fmt.Sprintf("Wave %d：%s", nextWave, msg)

	seeded, serr := mvSeedWaveTasks(ctx, onlyTags, msg, nextWave)
	if serr != nil {
		a.errf("peer: %v", serr)
		return 1
	}
	if seeded == 0 && ctx.mode != orchestrator.ModeTeam {
		a.errf("peer: 没有匹配到可续波的非组长成员")
		return 1
	}
	ctx.skipSeed = true
	// Persist full manifest before filtering active worker pool for --only steer waves.
	_ = mvSaveDiscussManifest(ctx, nextWave, m.CreatedAt)
	if len(onlyTags) > 0 {
		filtered := make([]mvDiscBranch, 0, len(ctx.branches))
		for _, br := range ctx.branches {
			if (ctx.mode == orchestrator.ModeTeam && br.isLead) || onlyTags[strings.ToLower(br.tag)] {
				filtered = append(filtered, br)
			}
		}
		ctx.branches = filtered
	}

	branchDirs := make([]string, len(ctx.branches))
	for i := range ctx.branches {
		branchDirs[i] = ctx.branches[i].dir
	}
	sigCtx, stopTrap := mvSignalContext(a, func() []string { return branchDirs })
	defer stopTrap()
	ctx.sigCtx = sigCtx

	a.errf("[peer] discuss steer 启动：主话题=%s Wave=%d 续波任务=%d", root, nextWave, seeded)
	run := ctx.runAsync()
	interrupted := sigCtx.Err() != nil
	stopTrap()
	if interrupted {
		return 143
	}
	return ctx.finish(run)
}

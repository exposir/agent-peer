// [INPUT]: 依赖 internal/gitwt 变更合并器与 Inspect 探针、internal/store 锁检测与同包 branch_common.go 摘要拼装器
// [OUTPUT]: 提供 cmdMerge（单支/全量多级自底向上合并、--land 着陆与 --unmerged --land 跳过已清理 worktree）、幂等 stampLandedBranches、brPrecheckLand 孤立提示与 cmdWait 阻塞等待
// [POS]: internal/cmd 的分支收敛与同步等待命令层，负责子分支结论回灌、Git 着陆预检与并发汇合
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package cmd

import (
	"fmt"
	"github.com/exposir/agent-peer/internal/gitwt"
	"github.com/exposir/agent-peer/internal/store"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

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
		unmergedEligible := func(topic string) bool {
			if topic == "" {
				return false
			}
			return !(land && store.WtGet(a.topicDir(topic), "cleaned") != "")
		}
		if from == "" {
			activeM := a.Cfg.ScopeActiveMainTopic(scope)
			activeHasUnmerged := false
			if activeM != "" && brFileExists(filepath.Join(a.topicDir(activeM), "branches")) {
				for _, bCand := range store.ReadLines(filepath.Join(a.topicDir(activeM), "branches")) {
					if unmergedEligible(bCand) && brFileExists(filepath.Join(a.topicDir(bCand), "parent")) && !brFileExists(filepath.Join(a.topicDir(bCand), "merged")) {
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
						if unmergedEligible(bCand) && brFileExists(filepath.Join(a.topicDir(bCand), "parent")) && !brFileExists(filepath.Join(a.topicDir(bCand), "merged")) {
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
			if !unmergedEligible(bc) {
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
		defer func() {
			if len(landedOK) > 0 {
				stampLandedBranches(a, landedOK)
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

// stampLandedBranches marks each git-landed branch merged and syncs state.json
// once; branches already carrying a merged marker are skipped to avoid double writes.
func stampLandedBranches(a *App, landed []string) {
	ts := brNow()
	for _, lb := range landed {
		lbdir := a.topicDir(lb)
		if brFileExists(filepath.Join(lbdir, "merged")) {
			continue
		}
		_ = os.WriteFile(filepath.Join(lbdir, "merged"), []byte(ts+"\n"), 0o644)
		_ = store.StateWrite(lbdir, "merged", 0, "", "已合入主仓")
	}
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
			insp := gitwt.Inspect(lbdir)
			if insp.State == "orphaned" {
				return brFail(a, "分支 %s 的 worktree 与分支均已不存在；可运行 peer gc --yes 核销标记，确认已合入后运行 peer merge %s --no-ask 归档", lb, lb)
			}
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

	if !cmdDigitsOnly.MatchString(timeoutRaw) {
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

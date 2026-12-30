// [INPUT]: 依赖 internal/gitwt 工作树回收与 Inspect 探针、internal/store 锁存活与原子写、internal/proc 有界尾读与同包 ops_common.go、ops_gc_compress.go
// [OUTPUT]: 提供 cmdRunning（活跃会话快照 + 64KB 有界尾读）、cmdGCTopicLock（干跑只读检查与 --yes 持 guard 锁摘除僵死锁）与 cmdGC（零副作用 --yes 垃圾回收、孤立 worktree 标记核销与 --compress-days 存储压缩入口）
// [POS]: internal/cmd 的运行时巡检与过期资产回收层，守护孤儿锁清理、陈旧话题归档、孤立 worktree 对账与 worktree 释放，仅改写实际变化的登记文件
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package cmd

import (
	"fmt"
	"github.com/exposir/agent-peer/internal/gitwt"
	"github.com/exposir/agent-peer/internal/proc"
	"github.com/exposir/agent-peer/internal/store"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

func (a *App) cmdRunning(args []string) int {
	scope := bcDetectedScope()
	proj := false
	projDir := ""
	for i := 0; i < len(args); {
		f := args[i]
		switch f {
		case "--scope":
			if i+1 >= len(args) {
				a.errf("peer: %s 需要参数", f)
				return 1
			}
			scope = args[i+1]
			proj = false
			i += 2
		case "--project":
			proj = true
			scope = ""
			if i+1 < len(args) && !strings.HasPrefix(args[i+1], "--") {
				projDir = args[i+1]
				i += 2
			} else {
				projDir, _ = os.Getwd()
				i++
			}
		case "--all":
			scope = ""
			proj = false
			i++
		default:
			a.errf("peer: 未知参数：%s", f)
			return 1
		}
	}
	if scope != "" && !bcCheckScope(a, scope) {
		return 1
	}
	projRoot := ""
	if proj {
		if !opsIsDir(projDir) {
			a.errf("peer: 工作目录不存在：%s", projDir)
			return 1
		}
		projRoot = opsGitMainTop(projDir)
	}

	topicsDir := filepath.Join(a.Cfg.PeerHome, "topics")
	shown := 0
	for _, t := range opsGlobNames(topicsDir) {
		d := filepath.Join(topicsDir, t)
		pidPath := filepath.Join(d, "lock", "pid")
		if !opsIsFile(pidPath) {
			continue
		}
		pid, alive := store.LockAlive(d)
		if !alive || pid <= 0 {
			continue
		}
		if scope != "" && !opsContainExactLine(filepath.Join(a.Cfg.PeerHome, "current", scope, ".topics"), t) {
			continue
		}
		infoPath := filepath.Join(d, "lock", "info")
		agent := opsKVFirst(infoPath, "agent")
		cwd := opsKVFirst(infoPath, "cwd")
		if agent == "" {
			agent = opsMetaGet(d, "agent")
		}
		if cwd == "" {
			cwd = opsMetaGet(d, "cwd")
		}
		if projRoot != "" {
			tRepo := opsWtGet(d, "repo")
			tProj := ""
			if tRepo != "" {
				tProj = opsGitMainTop(tRepo)
			} else if cwd != "" {
				tProj = opsGitMainTop(cwd)
			}
			if tProj != projRoot {
				continue
			}
		}
		to := opsKVFirst(infoPath, "timeout")
		elapsed := opsElapsed(pid, filepath.Join(d, "lock"))
		raw := opsLatestRawLog(d)
		a.outf("# %s", t)
		ag := agent
		if ag == "" {
			ag = "?"
		}
		toS := to
		if toS == "" {
			toS = "?"
		}
		cwdS := cwd
		if cwdS == "" {
			cwdS = "?"
		}
		a.outf("agent=%s 进程=%d 已运行=%s（超时 %s 秒）目录=%s", ag, pid, opsFormatDur(elapsed), toS, cwdS)
		if raw != "" {
			if st, err := os.Stat(raw); err == nil && st.Mode().IsRegular() {
				if b, rerr := proc.ReadTail(raw, proc.TailReadBytes); rerr == nil {
					if st.Size() > proc.TailReadBytes {
						b = proc.DropPartialFirstLine(b)
					}
					age := int(time.Now().Unix() - st.ModTime().Unix())
					if age < 0 {
						age = 0
					}
					a.outf("原始输出：%s（%d 字节，%s 前更新）", raw, st.Size(), opsFormatDur(age))
					for _, ln := range opsRawTailLines(string(b)) {
						a.outf("  | %s", ln)
					}
				}
			}
		}
		kids := opsChildProcLines(a, pid, filepath.Join(d, "lock"))
		if len(kids) > 0 {
			a.outf("子进程（PID PPID 已运行 状态 命令）：")
			for _, ln := range kids {
				a.outf("  %s", ln)
			}
		}
		if cwd != "" && opsGitOK(cwd) {
			ch := opsGitShortStatus(cwd)
			n := opsCountLinesLoose(strings.TrimRight(ch, "\n"))
			a.outf("工作目录未提交改动（可能含别人的）：%d 个文件", n)
			if ch != "" {
				count := 0
				for _, ln := range strings.Split(strings.TrimRight(ch, "\n"), "\n") {
					if ln == "" {
						continue
					}
					a.outf("  %s", ln)
					count++
					if count >= 15 {
						break
					}
				}
			}
		}
		a.outf("")
		shown++
	}
	if projRoot != "" {
		if shown == 0 {
			a.outf("（项目 %s 没有正在进行的轮次）", projRoot)
		}
	} else {
		if shown == 0 {
			if scope != "" {
				a.outf("（没有正在进行的轮次（作用域 %s））", scope)
			} else {
				a.outf("（没有正在进行的轮次）")
			}
		}
		if scope != "" {
			a.outf("并发：%d/%d（作用域 %s，主话题 + 分支）", shown, opsMaxParallel(a), scope)
		}
	}
	resDir := filepath.Join(a.Cfg.PeerHome, "res")
	for _, name := range opsGlobDirNames(resDir) {
		r := filepath.Join(resDir, name)
		pidFile := filepath.Join(r, "pid")
		if !opsIsFile(pidFile) {
			continue
		}
		b, err := os.ReadFile(pidFile)
		if err != nil {
			continue
		}
		h := opsFirstLineReadR(string(b))
		if h == "" {
			continue
		}
		if !opsKillZeroStr(h) {
			continue
		}
		a.outf("独占资源 %s：话题 %s 占用（进程 %s）", name, opsReadTextTrim(filepath.Join(r, "topic")), h)
	}
	return 0
}

func opsOpencodeServePids() string {
	out, err := exec.Command("pgrep", "-f", `opencode[^ ]* serve --service`).Output()
	if err != nil {
		return ""
	}
	return strings.Join(strings.Fields(string(out)), " ")
}

func (a *App) cmdGCTopicLock(topic string, yes bool) int {
	lockDir := filepath.Join(a.Cfg.TopicDir(topic), "lock")
	if !opsIsDir(lockDir) {
		a.outf("残留锁（无）：%s", lockDir)
		return 0
	}
	if !yes {
		return a.gcTopicLockCheck(topic, lockDir, false)
	}
	rc := 0
	store.WithLockGuard(lockDir, func() bool {
		rc = a.gcTopicLockCheck(topic, lockDir, true)
		return rc == 0
	})
	return rc
}

func (a *App) gcTopicLockCheck(topic, lockDir string, yes bool) int {
	if !opsIsDir(lockDir) {
		a.outf("残留锁（无）：%s", lockDir)
		return 0
	}
	if pid, alive := store.LockOwnerAlive(lockDir); alive {
		if pid > 0 {
			a.errf("peer: 话题 %s 的锁仍被活跃进程 %d 持有，拒绝清理", topic, pid)
		} else {
			a.errf("peer: 话题 %s 的锁刚创建（60 秒宽限期内），拒绝清理", topic)
		}
		return 1
	}
	pidPath := filepath.Join(lockDir, "pid")
	roundPath := filepath.Join(lockDir, "round")
	pid := ""
	if opsIsFile(pidPath) {
		if b, err := os.ReadFile(pidPath); err == nil {
			pid = opsFirstLineReadR(string(b))
		}
	}
	roundSnap, _ := os.ReadFile(roundPath)
	pidShow := pid
	if pidShow == "" {
		pidShow = "?"
	}
	mark := "可删"
	if yes {
		mark = "已删"
	}
	a.outf("残留锁（%s）：%s（进程 %s 已退出或非原持锁进程）", mark, lockDir, pidShow)
	if !yes {
		return 0
	}
	// Re-verify pid and round snapshot under the exclusive flock before reaping.
	curPid := ""
	if opsIsFile(pidPath) {
		if b, err := os.ReadFile(pidPath); err == nil {
			curPid = opsFirstLineReadR(string(b))
		}
	}
	curRound, _ := os.ReadFile(roundPath)
	if curPid != pid || string(curRound) != string(roundSnap) {
		a.errf("peer: 清理期间锁已被新进程 %s 接管，已放弃删除", curPid)
		return 1
	}
	if len(roundSnap) > 0 {
		proc.ReapStale(lockDir, a.Cfg.RoundsDir(), a.Stderr)
	}
	if err := os.RemoveAll(lockDir); err != nil {
		a.errf("peer: 删除残留锁失败：%v", err)
		return 1
	}
	gcHealRunningState(filepath.Dir(lockDir), "残留锁已由 GC 回收，原进程已退出")
	return 0
}

func gcHealRunningState(dir, note string) bool {
	st := store.StateRead(dir)
	if st == nil || st.Status != "running" {
		return false
	}
	rc := st.LastRC
	if rc == 0 {
		rc = 143
	}
	_ = store.StateWrite(dir, "interrupted", rc, st.Goal, note)
	return true
}

func (a *App) cmdGC(args []string) int {
	yes := false
	onlyTopic := ""
	compressDays := -1
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--yes" {
			yes = true
		} else if arg == "--topic" {
			if i+1 >= len(args) {
				a.errf("peer: --topic 需要参数")
				return 1
			}
			i++
			onlyTopic = args[i]
			if err := coreCheckTopic(onlyTopic); err != nil {
				a.errf("peer: %v", err)
				return 1
			}
		} else if arg == "--compress-days" {
			if i+1 >= len(args) {
				a.errf("peer: --compress-days 需要参数")
				return 1
			}
			i++
			raw := args[i]
			n, err := strconv.Atoi(raw)
			if !opsDigitsRe.MatchString(raw) || err != nil {
				a.errf("peer: --compress-days 只能是非负整数：%s", raw)
				return 1
			}
			compressDays = n
		} else {
			a.errf("peer: 未知参数：%s", arg)
			return 1
		}
	}
	topicsDir := filepath.Join(a.Cfg.PeerHome, "topics")
	if onlyTopic != "" {
		rc := a.cmdGCTopicLock(onlyTopic, yes)
		if rc == 0 && compressDays >= 0 {
			a.gcCompressAndCheckpoint(topicsDir, compressDays, yes, onlyTopic)
		}
		return rc
	}
	daysStr := os.Getenv("PEER_GC_DAYS")
	if daysStr == "" {
		daysStr = "1"
	}
	if !opsDigitsRe.MatchString(daysStr) {
		a.errf("peer: PEER_GC_DAYS 只能是非负整数：%s", daysStr)
		return 1
	}
	days, _ := strconv.Atoi(daysStr)
	cutoff := time.Duration(days) * 24 * time.Hour
	mark := "可删"
	if yes {
		mark = "已删"
	}
	nl, ns, np, ne, nb, nr, nw, nz, na := 0, 0, 0, 0, 0, 0, 0, 0, 0
	gone := map[string]bool{}
	lockToks := map[string]bool{}
	staleLocked := map[string]bool{}

	type entry struct {
		path      string
		topicLock bool
	}
	var entries []entry
	for _, t := range opsGlobNames(topicsDir) {
		p := filepath.Join(topicsDir, t, "lock")
		if opsIsDir(p) {
			entries = append(entries, entry{path: p, topicLock: true})
		}
	}
	resDir := filepath.Join(a.Cfg.PeerHome, "res")
	for _, n := range opsGlobNames(resDir) {
		p := filepath.Join(resDir, n)
		if opsIsDir(p) {
			entries = append(entries, entry{path: p})
		}
	}
	curDir := filepath.Join(a.Cfg.PeerHome, "current")
	for _, n := range opsGlobNames(curDir) {
		p := filepath.Join(curDir, n, ".admit")
		if opsIsDir(p) {
			entries = append(entries, entry{path: p})
		}
	}

	// 1. Deadlocks
	for _, e := range entries {
		l := e.path
		roundPath := filepath.Join(l, "round")
		if opsIsFile(roundPath) {
			if tok := opsKVFirst(roundPath, "token"); tok != "" {
				lockToks[tok] = true
			}
		}
		pidPath := filepath.Join(l, "pid")
		pid := ""
		if opsIsFile(pidPath) {
			if b, err := os.ReadFile(pidPath); err == nil {
				pid = opsFirstLineReadR(string(b))
			}
		}
		if _, alive := store.LockOwnerAlive(l); alive {
			continue
		}
		pidShow := pid
		if pidShow == "" {
			pidShow = "?"
		}
		a.outf("残留锁（%s）：%s（进程 %s 已退出或非原持锁进程）", mark, l, pidShow)
		nl++
		if !yes {
			continue
		}
		store.WithLockGuard(l, func() bool {
			if !opsIsDir(l) {
				return false
			}
			if _, alive := store.LockOwnerAlive(l); alive {
				return false
			}
			curPid := ""
			if opsIsFile(pidPath) {
				if b, err := os.ReadFile(pidPath); err == nil {
					curPid = opsFirstLineReadR(string(b))
				}
			}
			if curPid != pid {
				return false
			}
			if e.topicLock {
				d := strings.TrimSuffix(l, string(filepath.Separator)+"lock")
				t := filepath.Base(d)
				if !opsIsFile(filepath.Join(d, "meta")) && !opsHasRecent(d, cutoff) {
					staleLocked[t] = true
				}
			}
			if opsIsFile(roundPath) {
				proc.ReapStale(l, a.Cfg.RoundsDir(), a.Stderr)
			}
			_ = os.RemoveAll(l)
			if e.topicLock {
				d := strings.TrimSuffix(l, string(filepath.Separator)+"lock")
				gcHealRunningState(d, "残留锁已由 GC 回收，原进程已退出")
			}
			return true
		})
	}

	// 1b. Orphan round markers
	roundsDir := a.Cfg.RoundsDir()
	if opsIsDir(roundsDir) {
		for _, name := range opsGlobNames(roundsDir) {
			rf := filepath.Join(roundsDir, name)
			if !opsIsFile(rf) {
				continue
			}
			if lockToks[name] {
				continue
			}
			if !opsOlderThanFile(rf, time.Minute) {
				continue
			}
			if opsLsofHolds(rf) {
				continue
			}
			a.outf("孤立标记（%s）：%s", mark, rf)
			nr++
			if yes {
				_ = os.Remove(rf)
			}
		}
	}

	// 2. Empty shell topics
	for _, t := range opsGlobNames(topicsDir) {
		d := filepath.Join(topicsDir, t)
		if !opsIsDir(d) {
			continue
		}
		if opsIsFile(filepath.Join(d, "meta")) {
			continue
		}
		if opsLockAliveTopic(d) {
			continue
		}
		if !staleLocked[t] {
			if opsHasRecent(d, cutoff) {
				continue
			}
		}
		a.outf("空壳话题（%s）：%s（首轮没建成会话）", mark, t)
		ns++
		gone[t] = true
		if yes {
			_ = os.RemoveAll(d)
			_ = os.Remove(filepath.Join(a.Cfg.PeerHome, ".guards", "topic-"+t+"-lock.guard"))
		}
	}

	// 2b. Lockless zombie running states (status=="running" with no lock dir, excluding deleted empty shells)
	for _, t := range opsGlobNames(topicsDir) {
		if gone[t] {
			continue
		}
		d := filepath.Join(topicsDir, t)
		if !opsIsDir(d) || opsIsDir(filepath.Join(d, "lock")) {
			continue
		}
		stPath := filepath.Join(d, "state.json")
		if !opsIsFile(stPath) || !opsOlderThanFile(stPath, time.Minute) {
			continue
		}
		st := store.StateRead(d)
		if st == nil || st.Status != "running" {
			continue
		}
		nz++
		if yes {
			gcHealRunningState(d, "无存活进程与锁，GC 已修正假活状态")
			a.outf("假活运行态（已修复）：%s（无锁无进程，已标为 interrupted）", t)
		} else {
			a.outf("假活运行态（可修复）：%s（无锁无进程，将标为 interrupted）", t)
		}
	}

	// 3. Dangling pointers and scope registrations
	for _, sid := range opsGlobNames(curDir) {
		sd := filepath.Join(curDir, sid)
		if !opsIsDir(sd) {
			continue
		}
		var files []string
		if ents, err := os.ReadDir(sd); err == nil {
			for _, e := range ents {
				if strings.HasPrefix(e.Name(), ".") {
					continue
				}
				files = append(files, filepath.Join(sd, e.Name()))
			}
		}
		files = append(files, filepath.Join(sd, ".last"))
		cleanedScope := false
		for _, f := range files {
			if !opsIsFile(f) {
				continue
			}
			t := ""
			if b, err := os.ReadFile(f); err == nil {
				t = opsFirstLineReadR(string(b))
			}
			base := filepath.Base(f)
			why := ""
			if base == ".last" {
				if opsKnownAgent(t) {
					continue
				}
				why = "已移除的 agent " + t
			} else if !opsKnownAgent(base) {
				why = "已移除的 agent " + base
			} else if opsTopicGone(a, gone, t) {
				why = "话题 " + t + " 不存在"
			} else {
				continue
			}
			if !opsOlderThanFile(f, 10*time.Minute) {
				continue
			}
			a.outf("悬空指针（%s）：%s（%s）", mark, f, why)
			np++
			if yes {
				if err := os.Remove(f); err == nil {
					cleanedScope = true
				}
			}
		}
		tf := filepath.Join(sd, ".topics")
		if opsIsFile(tf) {
			if b, err := os.ReadFile(tf); err == nil {
				tot, kept := 0, 0
				var keep strings.Builder
				for _, raw := range strings.Split(string(b), "\n") {
					t := strings.Trim(raw, " \t")
					if t == "" {
						continue
					}
					tot++
					if !opsTopicGone(a, gone, t) {
						keep.WriteString(t + "\n")
						kept++
					}
				}
				removed := tot - kept
				if removed > 0 {
					ne += removed
					a.outf("作用域登记（%s）：%s 里 %d 条指向不存在的话题", mark, tf, removed)
					if yes {
						if keep.Len() > 0 {
							_ = store.AtomicWriteFile(tf, []byte(keep.String()), 0o644)
						} else if err := os.Remove(tf); err == nil {
							cleanedScope = true
						}
					}
				}
			}
		}
		if yes && cleanedScope {
			_ = os.Remove(sd)
		}
	}

	// 4. Branch lists
	if yes {
		for _, t := range opsGlobNames(topicsDir) {
			f := filepath.Join(topicsDir, t, "branches")
			if !opsIsFile(f) {
				continue
			}
			b, err := os.ReadFile(f)
			if err != nil {
				continue
			}
			orig := string(b)
			var keep strings.Builder
			removed := 0
			for _, raw := range strings.Split(orig, "\n") {
				line := strings.Trim(raw, " \t")
				if line == "" {
					continue
				}
				if !opsTopicGone(a, gone, line) {
					keep.WriteString(line + "\n")
				} else {
					removed++
				}
			}
			if removed == 0 || keep.String() == orig {
				continue
			}
			if keep.Len() == 0 {
				if orig != "" {
					_ = os.Remove(f)
				}
			} else {
				_ = store.AtomicWriteFile(f, []byte(keep.String()), 0o644)
			}
		}
	}

	// 5. Report-only items
	for _, t := range opsGlobNames(topicsDir) {
		d := filepath.Join(topicsDir, t)
		if !opsIsDir(d) {
			continue
		}
		if !opsIsFile(filepath.Join(d, "parent")) || !opsIsFile(filepath.Join(d, "meta")) || opsIsFile(filepath.Join(d, "merged")) {
			continue
		}
		nb++
		c := opsMetaGet(d, "cwd")
		if c == "" || !opsIsDir(c) {
			continue
		}
		gd, _ := exec.Command("git", "-C", c, "rev-parse", "--git-dir").Output()
		gc, _ := exec.Command("git", "-C", c, "rev-parse", "--git-common-dir").Output()
		if strings.TrimSpace(string(gd)) == strings.TrimSpace(string(gc)) {
			continue
		}
		n := opsCountLinesLoose(opsGitShortStatus(c))
		if n > 0 {
			a.outf("未合并分支的 worktree 有未提交改动：%s → %s（%d 个文件，核对后合回主工作树或丢弃）", t, c, n)
		}
	}

	// 5b. Orphan worktree metadata reconciliation (Git directory + branch both gone).
	for _, t := range opsGlobNames(topicsDir) {
		d := filepath.Join(topicsDir, t)
		if !opsIsFile(filepath.Join(d, "worktree")) ||
			opsIsFile(filepath.Join(d, "merged")) ||
			opsIsFile(filepath.Join(d, "closed")) {
			continue
		}
		if _, alive := store.LockOwnerAlive(filepath.Join(d, "lock")); alive {
			continue
		}
		if insp := gitwt.Inspect(d); insp.State != "orphaned" {
			continue
		}
		nw++
		if yes {
			if err := gitwt.MarkCleaned(d, "worktree-and-branch-missing"); err != nil {
				a.errf("peer: 修复孤立 worktree 标记失败 %s：%v", t, err)
				continue
			}
			a.outf("孤立 worktree 标记（已修复）：%s（目录与分支均已不存在）", t)
		} else {
			a.outf("孤立 worktree 标记（可修复）：%s（目录与分支均已不存在）", t)
		}
	}

	// 5c. Empty worktrees repo shell dirs, orphan deleted-topic guard files, and legacy res/*.guard.
	wtRoot := filepath.Join(a.Cfg.PeerHome, "worktrees")
	if opsIsDir(wtRoot) {
		for _, name := range opsGlobNames(wtRoot) {
			p := filepath.Join(wtRoot, name)
			if !opsIsDir(p) {
				continue
			}
			ents, err := os.ReadDir(p)
			if err == nil && len(ents) == 0 {
				na++
				a.outf("空 worktree 壳目录（%s）：%s", mark, p)
				if yes {
					_ = os.Remove(p)
				}
			}
		}
	}
	guardsDir := filepath.Join(a.Cfg.PeerHome, ".guards")
	if opsIsDir(guardsDir) {
		for _, name := range opsGlobNames(guardsDir) {
			if !strings.HasPrefix(name, "topic-") || !strings.HasSuffix(name, "-lock.guard") {
				continue
			}
			topicName := strings.TrimSuffix(strings.TrimPrefix(name, "topic-"), "-lock.guard")
			if topicName == "" || gone[topicName] || opsIsDir(filepath.Join(topicsDir, topicName)) {
				continue
			}
			gp := filepath.Join(guardsDir, name)
			if !opsIsFile(gp) {
				continue
			}
			na++
			a.outf("孤立守卫文件（%s）：%s（话题已不存在）", mark, gp)
			if yes {
				_ = os.Remove(gp)
			}
		}
	}
	if opsIsDir(resDir) {
		for _, name := range opsGlobNames(resDir) {
			if !strings.HasSuffix(name, ".guard") {
				continue
			}
			gp := filepath.Join(resDir, name)
			if !opsIsFile(gp) {
				continue
			}
			na++
			a.outf("旧版资源守卫（%s）：%s", mark, gp)
			if yes {
				_ = os.Remove(gp)
			}
		}
	}

	compressSum := gcCompressSummary{}
	if compressDays >= 0 {
		compressSum = a.gcCompressAndCheckpoint(topicsDir, compressDays, yes, "")
	}
	rmExtra := ""
	if nr != 0 {
		rmExtra += fmt.Sprintf("、孤立标记 %d", nr)
	}
	if nz != 0 {
		rmExtra += fmt.Sprintf("、假活状态 %d", nz)
	}
	if na != 0 {
		rmExtra += fmt.Sprintf("、辅助残留 %d", na)
	}
	a.outf("汇总：死锁 %d、空壳话题 %d、悬空指针 %d、作用域登记 %d 条%s（%s）", nl, ns, np, ne, rmExtra, mark)
	if compressDays >= 0 {
		compressMark := "可压缩"
		if yes {
			compressMark = "已压缩"
		}
		a.outf("存储压缩：日志 %d 个、WAL 回收 %d 个（%s）", compressSum.logs, compressSum.walCount, compressMark)
	}
	if nb != 0 {
		a.outf("未合并的分支共 %d 个：只报告不删；除上面点名的，其余只是历史记录，不影响使用", nb)
	}
	if pidOut := opsOpencodeServePids(); pidOut != "" {
		a.outf("opencode 常驻服务在跑（进程 %s）：不归 peer 管，要停由你决定", pidOut)
	}
	if !yes && (nl+ns+np+ne+nr+nw+nz+na) != 0 {
		a.outf("加 --yes 删除以上可删项")
	}
	if !yes && compressDays >= 0 && (compressSum.logs+compressSum.walCount) != 0 {
		a.outf("加 --yes 执行以上压缩与 WAL 回收")
	}
	return 0
}

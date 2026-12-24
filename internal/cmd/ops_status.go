// [INPUT]: 依赖 internal/store 用量统计与同包 ops_common.go 的纯 Go 仓库根缓存及锁状态探测器
// [OUTPUT]: 提供 cmdStatus（单作用域状态）与 opsStatusProject（16 协程并发项目级全话题聚合与 JSON 输出）
// [POS]: internal/cmd 的会话与项目状态聚合视图层，驱动 peer status 与 peer status --project 高速扫描
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package cmd

import (
	"encoding/json"
	"fmt"
	"github.com/exposir/agent-peer/internal/store"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
)

func (a *App) cmdStatus(args []string) int {
	scope := bcDefaultScope()
	proj := false
	projDir := ""
	asJSON := false
	verbose := false
	for i := 0; i < len(args); {
		f := args[i]
		switch f {
		case "--scope":
			if i+1 >= len(args) {
				a.errf("peer: %s 需要参数", f)
				return 1
			}
			scope = args[i+1]
			i += 2
		case "--project":
			proj = true
			if i+1 < len(args) && !strings.HasPrefix(args[i+1], "--") {
				projDir = args[i+1]
				i += 2
			} else {
				projDir, _ = os.Getwd()
				i++
			}
		case "--json":
			asJSON = true
			i++
		case "--verbose":
			verbose = true
			i++
		default:
			a.errf("peer: 未知参数：%s", f)
			return 1
		}
	}
	if proj {
		if !opsIsDir(projDir) {
			a.errf("peer: 工作目录不存在：%s", projDir)
			return 1
		}
		return a.opsStatusProject(opsGitMainTop(projDir), asJSON, verbose)
	}
	if !bcCheckScope(a, scope) {
		return 1
	}
	sd := a.currentDir(scope)
	var combined strings.Builder
	if b, err := os.ReadFile(filepath.Join(sd, ".topics")); err == nil {
		combined.Write(b)
	}
	if entries, err := os.ReadDir(sd); err == nil {
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), ".") || e.IsDir() {
				continue
			}
			if b, err := os.ReadFile(filepath.Join(sd, e.Name())); err == nil {
				combined.Write(b)
			}
		}
	}
	seen := map[string]bool{}
	shown := 0
	for _, raw := range strings.Split(combined.String(), "\n") {
		t := strings.Trim(raw, " \t")
		if t == "" || seen[t] {
			continue
		}
		seen[t] = true
		d := a.topicDir(t)
		if !opsIsFile(filepath.Join(d, "meta")) {
			continue
		}
		mark := ""
		if ag := opsMetaGet(d, "agent"); ag != "" {
			if cur := store.ReadTrim(a.Cfg.CurrentFile(scope, ag)); cur == t {
				mark = " [当前]"
			}
		}
		if opsIsFile(filepath.Join(d, "parent")) {
			p := opsReadTextTrim(filepath.Join(d, "parent"))
			if opsIsFile(filepath.Join(d, "merged")) {
				mark += fmt.Sprintf(" [分支←%s，已合并 %s]", p, opsReadTextTrim(filepath.Join(d, "merged")))
			} else if opsIsFile(filepath.Join(d, "closed")) {
				mark += fmt.Sprintf(" [分支←%s，已关闭 %s]", p, opsReadTextTrim(filepath.Join(d, "closed")))
			} else {
				mark += fmt.Sprintf(" [分支←%s，未合并]", p)
			}
		}
		a.outf("# %s%s", t, mark)
		updated := ""
		if fi, err := os.Stat(filepath.Join(d, "transcript.md")); err == nil {
			updated = fi.ModTime().Format("2006-01-02 15:04")
		}
		a.outf("agent=%s 会话=%s 轮次=%d 目录=%s 创建=%s 更新=%s%s",
			opsMetaGet(d, "agent"), opsMetaGet(d, "session"), opsTurnsCount(d),
			opsMetaGet(d, "cwd"), opsMetaGet(d, "created"), updated,
			opsUsageSuffix(opsTopicUsage(d)))
		if opsIsFile(filepath.Join(d, "worktree")) && opsWtGet(d, "cleaned") == "" {
			a.outf("worktree：%s（分支 %s）", opsWtGet(d, "path"), opsWtGet(d, "branch"))
		}
		if opsIsFile(filepath.Join(d, "plan.md")) {
			a.outf("编排计划：%s", filepath.Join(d, "plan.md"))
		}
		opsExcerpt(a, t, d)
		a.outf("")
		shown++
	}
	if shown == 0 {
		a.outf("（作用域 %s 还没用过 agent）", scope)
	}
	return 0
}

type opsStatusTopic struct {
	Topic     string              `json:"topic"`
	Agent     string              `json:"agent"`
	Session   string              `json:"session"`
	Cwd       string              `json:"cwd"`
	Parent    string              `json:"parent"`
	Status    string              `json:"status"`
	PID       *int                `json:"pid"`
	LastRC    any                 `json:"last_rc"`
	Turns     int                 `json:"turns"`
	Worktree  string              `json:"worktree"`
	Branch    string              `json:"branch"`
	Ahead     int                 `json:"ahead"`
	Dirty     int                 `json:"dirty"`
	Goal      string              `json:"goal"`
	Summary   string              `json:"summary"`
	UpdatedAt string              `json:"updated_at"`
	Usage     *store.UsageSummary `json:"usage,omitempty"`
}

type opsStatusProjectPayload struct {
	Project string              `json:"project"`
	Topics  []opsStatusTopic    `json:"topics"`
	Usage   *store.UsageSummary `json:"usage,omitempty"`
}

type opsStatusItem struct {
	topic     string
	agent     string
	session   string
	cwd       string
	parent    string
	status    string
	pid       *int
	lastRC    any
	turns     int
	worktree  string
	branch    string
	ahead     int
	dirty     int
	goal      string
	summary   string
	updatedAt string
	mtime     int64
	usage     *store.UsageSummary
}

// opsTopicUsage reads the topic's cumulative usage summary (usage.jsonl, with
// state.json embedded usage as fallback).
func opsTopicUsage(dir string) *store.UsageSummary {
	if u := store.ReadUsageSummary(dir); u != nil {
		return u
	}
	b, err := os.ReadFile(filepath.Join(dir, "state.json"))
	if err != nil {
		return nil
	}
	var tmp struct {
		Usage *store.UsageSummary `json:"usage"`
	}
	if json.Unmarshal(b, &tmp) != nil || tmp.Usage == nil || tmp.Usage.Turns == 0 {
		return nil
	}
	return tmp.Usage
}

func opsUsageSuffix(u *store.UsageSummary) string {
	if s := store.FormatUsageCompact(u); s != "" {
		return " 用量=" + s
	}
	return ""
}

func opsAddUsageSummary(dst, src *store.UsageSummary) {
	if dst == nil || src == nil {
		return
	}
	dst.Turns += src.Turns
	dst.InputTokens += src.InputTokens
	dst.OutputTokens += src.OutputTokens
	dst.CacheReadTokens += src.CacheReadTokens
	dst.CacheWriteTokens += src.CacheWriteTokens
	dst.CostUSD += src.CostUSD
	dst.DurationMS += src.DurationMS
}

func opsPyTruthy(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case string:
		return x != ""
	case float64:
		return x != 0
	case json.Number:
		if i, err := x.Int64(); err == nil {
			return i != 0
		}
		f, err := x.Float64()
		return err == nil && f != 0
	}
	return true
}

func opsPyStrVal(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	case bool:
		if x {
			return "True"
		}
		return "False"
	case float64:
		if x == float64(int64(x)) {
			return strconv.FormatInt(int64(x), 10)
		}
		return strconv.FormatFloat(x, 'f', -1, 64)
	case json.Number:
		return x.String()
	default:
		return fmt.Sprintf("%v", x)
	}
}

func opsPyInt(v any) int {
	switch x := v.(type) {
	case float64:
		return int(x)
	case string:
		if n, err := strconv.Atoi(strings.TrimSpace(x)); err == nil {
			return n
		}
	case json.Number:
		if n, err := x.Int64(); err == nil {
			return int(n)
		}
	}
	return 0
}

func opsStatusLockPID(tdir string) *int {
	pidFile := filepath.Join(tdir, "lock", "pid")
	if !opsIsFile(pidFile) {
		return nil
	}
	b, err := os.ReadFile(pidFile)
	if err != nil {
		return nil
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(b)))
	if err != nil {
		return nil
	}
	if err := syscall.Kill(pid, 0); err != nil {
		return nil
	}
	out, err := exec.Command("ps", "-o", "stat=", "-p", strconv.Itoa(pid)).Output()
	if err == nil && strings.HasPrefix(strings.TrimSpace(string(out)), "Z") {
		return nil
	}
	return &pid
}

func opsStatusDirtyCount(dir string) int {
	out, err := exec.Command("git", "-C", dir, "status", "--porcelain").Output()
	if err != nil {
		return 0
	}
	n := 0
	for _, ln := range strings.Split(string(out), "\n") {
		if strings.TrimSpace(ln) != "" {
			n++
		}
	}
	return n
}

func (a *App) opsStatusProject(projRoot string, asJSON, verbose bool) int {
	projReal := opsRealPath(projRoot)
	topicsDir := filepath.Join(a.Cfg.PeerHome, "topics")
	names := opsGlobDirNames(topicsDir)

	var gitMainCache sync.Map  // baseDir -> resolved main repo root
	var realPathCache sync.Map // proj -> resolved real path

	cachedRealPath := func(p string) string {
		if v, ok := realPathCache.Load(p); ok {
			return v.(string)
		}
		var resolved string
		if _, err := os.Stat(p); err == nil {
			resolved = opsRealPath(p)
		} else {
			resolved = p
		}
		realPathCache.Store(p, resolved)
		return resolved
	}
	cachedGitMain := func(baseDir string) string {
		if baseDir == "" {
			return ""
		}
		if v, ok := gitMainCache.Load(baseDir); ok {
			return v.(string)
		}
		resolved := opsPyGitMain(baseDir)
		gitMainCache.Store(baseDir, resolved)
		return resolved
	}

	results := make([]*opsStatusItem, len(names))
	workers := 16
	if len(names) < workers {
		workers = len(names)
	}
	if workers > 0 {
		idxCh := make(chan int, len(names))
		for i := range names {
			idxCh <- i
		}
		close(idxCh)

		var wg sync.WaitGroup
		wg.Add(workers)
		for w := 0; w < workers; w++ {
			go func() {
				defer wg.Done()
				for idx := range idxCh {
					name := names[idx]
					tdir := filepath.Join(topicsDir, name)
					meta := opsReadKVNoTrim(filepath.Join(tdir, "meta"))
					st := map[string]any{}
					if b, err := os.ReadFile(filepath.Join(tdir, "state.json")); err == nil {
						if err := json.Unmarshal(b, &st); err != nil || st == nil {
							st = map[string]any{}
						}
					}
					if len(meta) == 0 && len(st) == 0 {
						continue
					}
					wt := opsReadKVNoTrim(filepath.Join(tdir, "worktree"))
					wtCleaned := wt["cleaned"] != ""
					proj := ""
					if opsPyTruthy(st["project"]) {
						proj = cachedRealPath(opsPyStrVal(st["project"]))
					}
					if proj == "" {
						baseDir := ""
						if wt["repo"] != "" {
							baseDir = wt["repo"]
						} else if meta["cwd"] != "" {
							baseDir = meta["cwd"]
						} else if opsPyTruthy(st["cwd"]) {
							baseDir = opsPyStrVal(st["cwd"])
						}
						proj = cachedGitMain(baseDir)
					}
					if proj != projReal {
						continue
					}
					pid := opsStatusLockPID(tdir)
					mergedAt := opsReadTextTrim(filepath.Join(tdir, "merged"))
					closedAt := opsReadTextTrim(filepath.Join(tdir, "closed"))
					status := ""
					if pid != nil {
						status = "working"
					} else {
						s := opsPyStrVal(st["status"])
						switch s {
						case "needs_you", "merged", "closed", "waiting", "verified":
							status = s
						default:
							if closedAt != "" {
								status = "closed"
							} else if mergedAt != "" {
								status = "merged"
							} else {
								status = "waiting"
							}
						}
					}

					wtPath := ""
					if !wtCleaned {
						if wt["path"] != "" {
							wtPath = wt["path"]
						} else if opsPyTruthy(st["worktree"]) {
							wtPath = opsPyStrVal(st["worktree"])
						}
					}
					wtBranch := ""
					if !wtCleaned {
						if wt["branch"] != "" {
							wtBranch = wt["branch"]
						} else if opsPyTruthy(st["branch"]) {
							wtBranch = opsPyStrVal(st["branch"])
						}
					}
					wtRepo := wt["repo"]
					if wtRepo == "" {
						wtRepo = projReal
					}
					ahead, dirty := 0, 0
					if wtPath != "" && opsIsDir(wtPath) {
						dirty = opsStatusDirtyCount(wtPath)
						if wtBranch != "" {
							if out, err := exec.Command("git", "-C", wtRepo, "rev-list", "--count", "HEAD.."+wtBranch).Output(); err == nil {
								s := strings.TrimSpace(string(out))
								if s != "" && opsDigitsRe.MatchString(s) {
									if n, err := strconv.Atoi(s); err == nil {
										ahead = n
									}
								}
							}
						}
					}
					turns := 0
					rawDir := filepath.Join(tdir, "raw")
					if entries, err := os.ReadDir(rawDir); err == nil {
						for _, e := range entries {
							if strings.HasSuffix(e.Name(), ".log") {
								turns++
							}
						}
					} else if opsPyTruthy(st["turns"]) {
						turns = opsPyInt(st["turns"])
					}
					var mtime int64
					if fi, err := os.Stat(filepath.Join(tdir, "state.json")); err == nil && !fi.IsDir() {
						mtime = fi.ModTime().UnixNano()
					} else if fi, err := os.Stat(filepath.Join(tdir, "transcript.md")); err == nil && !fi.IsDir() {
						mtime = fi.ModTime().UnixNano()
					} else if fi, err := os.Stat(tdir); err == nil {
						mtime = fi.ModTime().UnixNano()
					}

					agent := meta["agent"]
					if agent == "" {
						agent = opsPyStrVal(st["agent"])
					}
					session := meta["session"]
					if session == "" {
						session = opsPyStrVal(st["session"])
					}
					cwd := meta["cwd"]
					if cwd == "" {
						cwd = opsPyStrVal(st["cwd"])
					}
					parent := opsReadTextTrim(filepath.Join(tdir, "parent"))
					if parent == "" {
						parent = opsPyStrVal(st["parent"])
					}
					goal := ""
					if opsPyTruthy(st["goal"]) {
						goal = opsPyStrVal(st["goal"])
					} else {
						taskTxt := opsReadTextTrim(filepath.Join(tdir, "task"))
						goal = opsTruncateRunes(strings.Join(strings.Fields(taskTxt), " "), 160)
					}
					lastRC := any(0)
					if v, ok := st["last_rc"]; ok {
						lastRC = v
					}
					item := opsStatusItem{
						topic:     name,
						agent:     agent,
						session:   session,
						cwd:       cwd,
						parent:    parent,
						status:    status,
						pid:       pid,
						lastRC:    lastRC,
						turns:     turns,
						worktree:  wtPath,
						branch:    wtBranch,
						ahead:     ahead,
						dirty:     dirty,
						goal:      goal,
						summary:   opsPyStrVal(st["summary"]),
						updatedAt: opsPyStrVal(st["updated_at"]),
						mtime:     mtime,
						usage:     opsTopicUsage(tdir),
					}
					results[idx] = &item
				}
			}()
		}
		wg.Wait()
	}

	items := make([]opsStatusItem, 0, len(names))
	for _, it := range results {
		if it != nil {
			items = append(items, *it)
		}
	}

	order := map[string]int{"working": 0, "needs_you": 1, "waiting": 2, "verified": 3, "merged": 4, "closed": 5}
	sort.SliceStable(items, func(i, j int) bool {
		oi, ok := order[items[i].status]
		if !ok {
			oi = 9
		}
		oj, ok := order[items[j].status]
		if !ok {
			oj = 9
		}
		if oi != oj {
			return oi < oj
		}
		return items[i].mtime > items[j].mtime
	})

	if asJSON {
		payload := opsStatusProjectPayload{Project: projReal, Topics: make([]opsStatusTopic, 0, len(items))}
		var total store.UsageSummary
		for _, it := range items {
			payload.Topics = append(payload.Topics, opsStatusTopic{
				Topic: it.topic, Agent: it.agent, Session: it.session, Cwd: it.cwd,
				Parent: it.parent, Status: it.status, PID: it.pid, LastRC: it.lastRC,
				Turns: it.turns, Worktree: it.worktree, Branch: it.branch,
				Ahead: it.ahead, Dirty: it.dirty, Goal: it.goal,
				Summary: it.summary, UpdatedAt: it.updatedAt, Usage: it.usage,
			})
			opsAddUsageSummary(&total, it.usage)
		}
		if total.Turns > 0 {
			payload.Usage = &total
		}
		enc := json.NewEncoder(a.Stdout)
		enc.SetEscapeHTML(false)
		enc.SetIndent("", "  ")
		if err := enc.Encode(payload); err != nil {
			a.errf("peer: %v", err)
			return 1
		}
		return 0
	}
	if len(items) == 0 {
		a.outf("（项目 %s 还没有 peer 话题）", projReal)
		return 0
	}
	a.outf("# 项目 %s（共 %d 个持久化话题）", projReal, len(items))
	groups := []struct{ key, title string }{
		{"working", "进行中（working）"},
		{"needs_you", "待介入（needs_you）"},
		{"waiting", "活跃待命（waiting）"},
		{"done", "已收尾（merged / closed）"},
	}
	for _, g := range groups {
		var sub []opsStatusItem
		for _, it := range items {
			if g.key == "done" {
				if it.status == "merged" || it.status == "closed" || it.status == "verified" {
					sub = append(sub, it)
				}
			} else if it.status == g.key {
				sub = append(sub, it)
			}
		}
		if len(sub) == 0 {
			continue
		}
		a.outf("")
		a.outf("## %s（%d）", g.title, len(sub))
		limit := len(sub)
		if g.key == "done" && !verbose && limit > 5 {
			limit = 5
		}
		for _, it := range sub[:limit] {
			wtInfo := ""
			if it.branch != "" {
				wtInfo = fmt.Sprintf(" branch=%s ahead=%d dirty=%d", it.branch, it.ahead, it.dirty)
			}
			parentInfo := ""
			if it.parent != "" {
				parentInfo = " ←" + it.parent
			}
			pidInfo := ""
			if it.pid != nil && *it.pid != 0 {
				pidInfo = fmt.Sprintf(" pid=%d", *it.pid)
			}
			rcInfo := ""
			if opsPyTruthy(it.lastRC) {
				rcInfo = " rc=" + opsPyStrVal(it.lastRC)
			}
			a.outf("- %s [%s] agent=%s 轮次=%d%s%s%s%s%s", it.topic, it.status, it.agent, it.turns, pidInfo, rcInfo, parentInfo, wtInfo, opsUsageSuffix(it.usage))
			if it.goal != "" {
				a.outf("  目标：%s", opsTruncateRunes(it.goal, 140))
			}
			if it.summary != "" {
				a.outf("  摘要：%s", opsTruncateRunes(it.summary, 160))
			}
		}
		if len(sub) > limit {
			a.outf("  …（另有 %d 个已收尾话题，加 --verbose 展开）", len(sub)-limit)
		}
	}
	return 0
}

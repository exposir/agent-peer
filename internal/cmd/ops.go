package cmd

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/exposir/agent-peer/internal/proc"
	"github.com/exposir/agent-peer/internal/store"
)

var (
	opsDigitsRe = regexp.MustCompile(`^[0-9]+$`)
	opsPsLineRe = regexp.MustCompile(`^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$`)
)

func opsAgentCLIAlt() string {
	parts := make([]string, 0, len(store.AgentOrder))
	for _, ag := range store.AgentOrder {
		parts = append(parts, regexp.QuoteMeta(store.AgentCLI(ag)))
	}
	return strings.Join(parts, "|")
}

// opsSkipArgsRe mirrors peer.sh descendants' grep -vE filter over the command column.
var opsSkipArgsRe = regexp.MustCompile(`^(timeout|setsid|bash .*peer[^ ]*\.sh|perl -e alarm|(([^ ]*/)?(node|bash|sh) )?([^ ]*/)?(` + opsAgentCLIAlt() + `)(\.exe)?( |$))`)

var opsWalkFound = errors.New("found")

func opsIsDir(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.IsDir()
}

func opsIsFile(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

// opsGlobNames mirrors a shell `dir/*` expansion (non-hidden entries, sorted).
func opsGlobNames(dir string) []string {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var out []string
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".") {
			continue
		}
		out = append(out, e.Name())
	}
	return out
}

func opsGlobDirNames(dir string) []string {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var out []string
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".") {
			continue
		}
		if !e.IsDir() {
			continue
		}
		out = append(out, e.Name())
	}
	return out
}

func opsRealPath(p string) string {
	abs, err := filepath.Abs(p)
	if err != nil {
		abs = p
	}
	if real, err := filepath.EvalSymlinks(abs); err == nil {
		return real
	}
	return abs
}

// opsResolveCommonDir inspects a gitdir (e.g. .git or .git/worktrees/<name>)
// for a commondir file and resolves the main repository root without forking git.
func opsResolveCommonDir(gitDir, workTreeTop string) string {
	commonFile := filepath.Join(gitDir, "commondir")
	if b, err := os.ReadFile(commonFile); err == nil {
		rel := strings.TrimSpace(string(b))
		if rel != "" {
			target := rel
			if !filepath.IsAbs(target) {
				target = filepath.Join(gitDir, target)
			}
			realTarget := opsRealPath(target)
			if filepath.Base(realTarget) == ".git" {
				return filepath.Dir(realTarget)
			}
		}
	}
	if filepath.Base(gitDir) == ".git" {
		return filepath.Dir(gitDir)
	}
	return workTreeTop
}

// opsGitMainTop resolves the main git repository root for d (handling normal repos,
// linked git worktrees via .git/commondir, and submodules) in pure Go without
// spawning git subprocesses, falling back to git rev-parse only on malformed layouts.
func opsGitMainTop(d string) string {
	if d == "" {
		return d
	}
	fi, err := os.Stat(d)
	if err != nil || !fi.IsDir() {
		return d
	}
	realD := opsRealPath(d)
	cur := realD
	for {
		dotGit := filepath.Join(cur, ".git")
		if gfi, gerr := os.Stat(dotGit); gerr == nil {
			if gfi.IsDir() {
				return opsResolveCommonDir(opsRealPath(dotGit), cur)
			}
			// Linked worktree or submodule: .git is a text file with "gitdir: <path>"
			if b, rerr := os.ReadFile(dotGit); rerr == nil {
				line := strings.TrimSpace(string(b))
				if idx := strings.IndexByte(line, '\n'); idx >= 0 {
					line = strings.TrimSpace(line[:idx])
				}
				if strings.HasPrefix(line, "gitdir:") {
					rawGitDir := strings.TrimSpace(strings.TrimPrefix(line, "gitdir:"))
					if rawGitDir != "" {
						if !filepath.IsAbs(rawGitDir) {
							rawGitDir = filepath.Join(cur, rawGitDir)
						}
						if st, serr := os.Stat(rawGitDir); serr == nil && st.IsDir() {
							return opsResolveCommonDir(opsRealPath(rawGitDir), cur)
						}
					}
				}
			}
			break
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			// Reached filesystem root without finding .git — not a git repo!
			return realD
		}
		cur = parent
	}

	// Fallback to git CLI only if .git file was non-standard
	out, err := exec.Command("git", "-C", d, "rev-parse", "--git-common-dir").Output()
	if err == nil {
		if cdir := strings.TrimSpace(string(out)); cdir != "" {
			p := cdir
			if !filepath.IsAbs(p) {
				p = filepath.Join(d, p)
			}
			if real, err := filepath.EvalSymlinks(p); err == nil && filepath.Base(real) == ".git" {
				return filepath.Dir(real)
			}
			if topOut, err2 := exec.Command("git", "-C", d, "rev-parse", "--show-toplevel").Output(); err2 == nil {
				if top := strings.TrimSpace(string(topOut)); top != "" {
					return opsRealPath(top)
				}
			}
		}
	}
	return realD
}

// opsPyGitMain mirrors status_project's git_main() Python helper.
func opsPyGitMain(path string) string {
	if path == "" || !opsIsDir(path) {
		return ""
	}
	return opsGitMainTop(path)
}

func opsKVFirst(path, key string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	prefix := key + "="
	for _, line := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(line, prefix) {
			return strings.TrimSuffix(strings.TrimPrefix(line, prefix), "\r")
		}
	}
	return ""
}

func opsMetaGet(dir, key string) string {
	return opsKVFirst(filepath.Join(dir, "meta"), key)
}

func opsWtGet(dir, key string) string {
	return opsKVFirst(filepath.Join(dir, "worktree"), key)
}

// opsFirstLineReadR mirrors bash `read -r var < file`.
func opsFirstLineReadR(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i]
	}
	return strings.Trim(s, " \t")
}

func opsReadTextTrim(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func opsReadKVNoTrim(path string) map[string]string {
	m := map[string]string{}
	b, err := os.ReadFile(path)
	if err != nil {
		return m
	}
	for _, line := range strings.Split(string(b), "\n") {
		line = strings.TrimSuffix(line, "\r")
		if idx := strings.IndexByte(line, '='); idx >= 0 {
			m[line[:idx]] = line[idx+1:]
		}
	}
	return m
}

func opsPIDLiveStr(s string) bool {
	s = strings.TrimSpace(s)
	if s == "" {
		return false
	}
	pid, err := strconv.Atoi(s)
	if err != nil {
		return false
	}
	if err := syscall.Kill(pid, 0); err != nil {
		return false
	}
	out, err := exec.Command("ps", "-o", "stat=", "-p", strconv.Itoa(pid)).Output()
	if err != nil {
		return true
	}
	return !strings.HasPrefix(strings.TrimSpace(string(out)), "Z")
}

func opsKillZeroStr(s string) bool {
	s = strings.TrimSpace(s)
	if s == "" {
		return false
	}
	pid, err := strconv.Atoi(s)
	if err != nil {
		return false
	}
	return syscall.Kill(pid, 0) == nil
}

func opsLockAliveTopic(d string) bool {
	pidPath := filepath.Join(d, "lock", "pid")
	if !opsIsFile(pidPath) {
		return false
	}
	b, err := os.ReadFile(pidPath)
	if err != nil {
		return false
	}
	pid := opsFirstLineReadR(string(b))
	if pid == "" {
		return false
	}
	return opsPIDLiveStr(pid)
}

func opsOlderThanFile(path string, d time.Duration) bool {
	fi, err := os.Stat(path)
	if err != nil {
		return false
	}
	return time.Since(fi.ModTime()) > d
}

func opsHasRecent(root string, cutoff time.Duration) bool {
	if !opsIsDir(root) {
		return false
	}
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return nil
		}
		if time.Since(info.ModTime()) < cutoff {
			return opsWalkFound
		}
		return nil
	})
	return errors.Is(err, opsWalkFound)
}

func opsKnownAgent(s string) bool {
	switch s {
	case "claude", "claude-code", "claudecode",
		"codex", "codex-cli",
		"pi",
		"opencode", "oc",
		"qoder", "qodercli",
		"dst", "dsh", "dsh-tui":
		return true
	}
	return false
}

func opsTopicGone(a *App, gone map[string]bool, t string) bool {
	if gone[t] {
		return true
	}
	return !opsIsDir(filepath.Join(a.Cfg.PeerHome, "topics", t))
}

func opsLsofHolds(path string) bool {
	p := ""
	if lp, err := exec.LookPath("lsof"); err == nil {
		p = lp
	} else if st, err := os.Stat("/usr/sbin/lsof"); err == nil && !st.IsDir() && st.Mode()&0o111 != 0 {
		p = "/usr/sbin/lsof"
	}
	if p == "" {
		return false
	}
	out, _ := exec.Command(p, "-t", "--", path).Output()
	return strings.TrimSpace(string(out)) != ""
}

func opsFormatDur(sec int) string {
	if sec < 0 {
		sec = 0
	}
	return fmt.Sprintf("%d 分 %02d 秒", sec/60, sec%60)
}

func opsElapsed(pid int, lockDir string) int {
	out, err := exec.Command("ps", "-o", "etimes=", "-p", strconv.Itoa(pid)).Output()
	if err == nil {
		s := strings.TrimSpace(strings.ReplaceAll(string(out), " ", ""))
		if opsDigitsRe.MatchString(s) {
			if n, err := strconv.Atoi(s); err == nil {
				return n
			}
		}
	}
	start := time.Now().Unix()
	if fi, err := os.Stat(lockDir); err == nil {
		start = fi.ModTime().Unix()
	}
	elapsed := int(time.Now().Unix() - start)
	if elapsed < 0 {
		elapsed = 0
	}
	return elapsed
}

func opsLatestRawLog(d string) string {
	rawDir := filepath.Join(d, "raw")
	entries, err := os.ReadDir(rawDir)
	if err != nil {
		return ""
	}
	last := ""
	for _, e := range entries {
		name := e.Name()
		if strings.HasPrefix(name, ".") || !strings.HasSuffix(name, ".log") {
			continue
		}
		last = name
	}
	if last == "" {
		return ""
	}
	return filepath.Join(rawDir, last)
}

func opsTruncateRunes(s string, n int) string {
	if n <= 0 {
		return s
	}
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}

func opsRawTailLines(raw string) []string {
	clean := proc.StripANSI(raw)
	var lines []string
	for _, ln := range strings.Split(clean, "\n") {
		if strings.TrimSpace(ln) == "" {
			continue
		}
		lines = append(lines, opsTruncateRunes(ln, 200))
	}
	if len(lines) > 3 {
		lines = lines[len(lines)-3:]
	}
	return lines
}

func opsFilterPsLines(raw string) []string {
	var out []string
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimRight(line, "\r")
		if strings.TrimSpace(line) == "" {
			continue
		}
		m := opsPsLineRe.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		if strings.HasPrefix(m[4], "Z") {
			continue
		}
		if opsSkipArgsRe.MatchString(m[5]) {
			continue
		}
		out = append(out, opsTruncateRunes(line, 160))
	}
	return out
}

func opsDescendantsRaw(rootPID int, psFull string) string {
	type row struct {
		pid, ppid int
		line      string
	}
	var rows []row
	for _, line := range strings.Split(psFull, "\n") {
		line = strings.TrimRight(line, "\r")
		m := opsPsLineRe.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		pid, e1 := strconv.Atoi(m[1])
		ppid, e2 := strconv.Atoi(m[2])
		if e1 != nil || e2 != nil {
			continue
		}
		rows = append(rows, row{pid: pid, ppid: ppid, line: line})
	}
	keep := map[int]bool{rootPID: true}
	for {
		added := false
		for _, r := range rows {
			if keep[r.ppid] && !keep[r.pid] {
				keep[r.pid] = true
				added = true
			}
		}
		if !added {
			break
		}
	}
	var sb strings.Builder
	for _, r := range rows {
		if keep[r.pid] && r.pid != rootPID {
			sb.WriteString(r.line)
			sb.WriteByte('\n')
		}
	}
	return sb.String()
}

func opsChildProcLines(a *App, rootPID int, lockDir string) []string {
	procs := proc.RoundChildProcs(lockDir, a.Cfg.RoundsDir())
	if len(procs) > 0 {
		pids := make([]string, 0, len(procs))
		for _, p := range procs {
			if p.PID > 0 {
				pids = append(pids, strconv.Itoa(p.PID))
			}
		}
		if len(pids) > 0 {
			out, err := exec.Command("ps", "-o", "pid=,ppid=,etime=,stat=,args=", "-p", strings.Join(pids, ",")).Output()
			if err == nil {
				if lines := opsFilterPsLines(string(out)); len(lines) > 0 {
					return lines
				}
			}
		}
	}
	out, err := exec.Command("ps", "-eo", "pid=,ppid=,etime=,stat=,args=").Output()
	if err != nil {
		return nil
	}
	return opsFilterPsLines(opsDescendantsRaw(rootPID, string(out)))
}

func opsMaxParallel(a *App) int {
	if a.Cfg != nil && a.Cfg.MaxParallel > 0 {
		return a.Cfg.MaxParallel
	}
	if v := os.Getenv("PEER_MAX_PARALLEL"); v != "" {
		if n, err := strconv.Atoi(strings.TrimSpace(v)); err == nil {
			return n
		}
	}
	return 32
}

func opsContainExactLine(path, line string) bool {
	b, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	for _, l := range strings.Split(string(b), "\n") {
		if l == line {
			return true
		}
	}
	return false
}

func opsGitOK(cwd string) bool {
	return exec.Command("git", "-C", cwd, "rev-parse", "--git-dir").Run() == nil
}

func opsGitShortStatus(cwd string) string {
	out, err := exec.Command("git", "-C", cwd, "status", "--short").Output()
	if err != nil {
		return ""
	}
	return string(out)
}

func opsCountLinesLoose(s string) int {
	n := 0
	for _, ln := range strings.Split(s, "\n") {
		if ln != "" {
			n++
		}
	}
	return n
}

func opsTurnsCount(d string) int {
	entries, err := os.ReadDir(filepath.Join(d, "raw"))
	if err != nil {
		return 0
	}
	n := 0
	for _, e := range entries {
		name := e.Name()
		if strings.HasPrefix(name, ".") {
			continue
		}
		if strings.HasSuffix(name, ".log") {
			n++
		}
	}
	return n
}

// opsExcerpt mirrors peer.sh excerpt: short transcripts whole; long keep head 40 / tail 80.
func opsExcerpt(a *App, topic, dir string) {
	b, err := os.ReadFile(filepath.Join(dir, "transcript.md"))
	if err != nil {
		return
	}
	content := string(b)
	n := strings.Count(content, "\n")
	if n <= 120 {
		fmt.Fprint(a.Stdout, content)
		return
	}
	// head -n 40
	count := 0
	headEnd := len(content)
	for i := 0; i < len(content); i++ {
		if content[i] == '\n' {
			count++
			if count == 40 {
				headEnd = i + 1
				break
			}
		}
	}
	fmt.Fprint(a.Stdout, content[:headEnd])
	fmt.Fprintf(a.Stdout, "…（省略 %d 行，完整记录：peer.sh show %s）\n", n-120, topic)
	lines := strings.Split(content, "\n")
	start := len(lines) - 80
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		start = len(lines) - 1 - 80
	}
	if start < 0 {
		start = 0
	}
	fmt.Fprint(a.Stdout, strings.Join(lines[start:], "\n"))
}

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

	var gitMainCache sync.Map // baseDir -> resolved main repo root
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
			if b, err := os.ReadFile(raw); err == nil {
				age := 0
				if fi, err := os.Stat(raw); err == nil {
					age = int(time.Now().Unix() - fi.ModTime().Unix())
					if age < 0 {
						age = 0
					}
				}
				a.outf("原始输出：%s（%d 字节，%s 前更新）", raw, len(b), opsFormatDur(age))
				for _, ln := range opsRawTailLines(string(b)) {
					a.outf("  | %s", ln)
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
	rc := 0
	store.WithLockGuard(lockDir, func() bool {
		if !opsIsDir(lockDir) {
			a.outf("残留锁（无）：%s", lockDir)
			return true
		}
		if pid, alive := store.LockOwnerAlive(lockDir); alive {
			if pid > 0 {
				a.errf("peer: 话题 %s 的锁仍被活跃进程 %d 持有，拒绝清理", topic, pid)
			} else {
				a.errf("peer: 话题 %s 的锁刚创建（60 秒宽限期内），拒绝清理", topic)
			}
			rc = 1
			return false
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
			return true
		}
		// Verify pid and round snapshot are unchanged inside exclusive flock BEFORE ReapStale.
		curPid := ""
		if opsIsFile(pidPath) {
			if b, err := os.ReadFile(pidPath); err == nil {
				curPid = opsFirstLineReadR(string(b))
			}
		}
		curRound, _ := os.ReadFile(roundPath)
		if curPid != pid || string(curRound) != string(roundSnap) {
			a.errf("peer: 清理期间锁已被新进程 %s 接管，已放弃删除", curPid)
			rc = 1
			return false
		}
		if len(roundSnap) > 0 {
			proc.ReapStale(lockDir, a.Cfg.RoundsDir(), a.Stderr)
		}
		if err := os.RemoveAll(lockDir); err != nil {
			a.errf("peer: 删除残留锁失败：%v", err)
			rc = 1
			return false
		}
		return true
	})
	return rc
}

func (a *App) cmdGC(args []string) int {
	yes := false
	onlyTopic := ""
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
		} else {
			a.errf("peer: 未知参数：%s", arg)
			return 1
		}
	}
	if onlyTopic != "" {
		return a.cmdGCTopicLock(onlyTopic, yes)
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
	nl, ns, np, ne, nb, nr := 0, 0, 0, 0, 0, 0
	gone := map[string]bool{}
	lockToks := map[string]bool{}
	staleLocked := map[string]bool{}

	type entry struct {
		path      string
		topicLock bool
	}
	var entries []entry
	topicsDir := filepath.Join(a.Cfg.PeerHome, "topics")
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
				_ = os.Remove(f)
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
							_ = os.WriteFile(tf, []byte(keep.String()), 0o644)
						} else {
							_ = os.Remove(tf)
						}
					}
				}
			}
		}
		if yes {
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
			var keep strings.Builder
			for _, raw := range strings.Split(string(b), "\n") {
				line := strings.Trim(raw, " \t")
				if line == "" {
					continue
				}
				if !opsTopicGone(a, gone, line) {
					keep.WriteString(line + "\n")
				}
			}
			if keep.Len() == 0 {
				_ = os.Remove(f)
			} else {
				_ = os.WriteFile(f, []byte(keep.String()), 0o644)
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
	rmExtra := ""
	if nr != 0 {
		rmExtra = fmt.Sprintf("、孤立标记 %d", nr)
	}
	a.outf("汇总：死锁 %d、空壳话题 %d、悬空指针 %d、作用域登记 %d 条%s（%s）", nl, ns, np, ne, rmExtra, mark)
	if nb != 0 {
		a.outf("未合并的分支共 %d 个：只报告不删；除上面点名的，其余只是历史记录，不影响使用", nb)
	}
	if pidOut := opsOpencodeServePids(); pidOut != "" {
		a.outf("opencode 常驻服务在跑（进程 %s）：不归 peer 管，要停由你决定", pidOut)
	}
	if !yes && (nl+ns+np+ne+nr) != 0 {
		a.outf("加 --yes 删除以上可删项")
	}
	return 0
}

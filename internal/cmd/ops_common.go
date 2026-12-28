// [INPUT]: 依赖标准库 os/filepath/syscall、internal/store 与同包 common.go 的文件及键值读取辅助
// [OUTPUT]: 提供纯 Go Git 主仓根解析器（opsGitMainTop）、锁存活校验、子进程树扫描与 .log/.log.gz 轮次计数及原始日志摘要提取器
// [POS]: internal/cmd 的运维观测与进程/仓库探测底座，支撑 status/running/gc 与分支仓库根归属判定
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package cmd

import (
	"errors"
	"fmt"
	"github.com/exposir/agent-peer/internal/proc"
	"github.com/exposir/agent-peer/internal/store"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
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

func opsIsDir(p string) bool  { return dirExists(p) }
func opsIsFile(p string) bool { return nonDirExists(p) }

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

func opsKVFirst(path, key string) string { return readKVFirstValue(path, key) }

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
		"dst", "dsh", "dsh-tui",
		"agy", "antigravity", "agy-cli":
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

// opsLatestRawLog returns the newest plain .log turn file; compressed .log.gz
// archives are ignored so live tail readers never try to parse gzip bytes.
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
	out, err := exec.Command("git", "-C", cwd, "-c", "core.quotepath=false", "status", "--short").Output()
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
		if strings.HasSuffix(name, ".log") || strings.HasSuffix(name, ".log.gz") {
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

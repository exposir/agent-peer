// [INPUT]: 依赖 encoding/json、os/exec Git 仓库探测与同包 UsageSummary/ParseKV
// [OUTPUT]: 提供 AtomicWriteFile（临时文件 + rename，失败清残）、TopicState（state.json 原子落盘）、ParseKV、meta 读写、transcript 追加、.log/.log.gz 轮次计数（Turns）与分支列表维护接口
// [POS]: internal/store 的单话题磁盘持久化核心，定义 Go CLI 与 Dashboard 共享的磁盘状态契约
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package store

import (
	"bufio"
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
	"syscall"
	"time"
	"unicode/utf8"
)

// TopicState mirrors ~/.peer/topics/<topic>/state.json (consumed by peer-dashboard).
type TopicState struct {
	Topic     string        `json:"topic"`
	Agent     string        `json:"agent"`
	Session   string        `json:"session"`
	CWD       string        `json:"cwd"`
	Project   string        `json:"project"`
	Parent    string        `json:"parent"`
	Worktree  string        `json:"worktree"`
	Branch    string        `json:"branch"`
	BaseSHA   string        `json:"base_sha"`
	Status    string        `json:"status"`
	LastRC    int           `json:"last_rc"`
	Turns     int           `json:"turns"`
	Readonly  bool          `json:"readonly,omitempty"`
	Mode      string        `json:"mode,omitempty"`
	Goal      string        `json:"goal"`
	Summary   string        `json:"summary"`
	MergedAt  string        `json:"merged_at"`
	ClosedAt  string        `json:"closed_at"`
	UpdatedAt string        `json:"updated_at"`
	Usage     *UsageSummary `json:"usage,omitempty"`
}

// rawLogRe matches plain and gzip-compressed turn logs (NNN-agent.log[.gz]).
var rawLogRe = regexp.MustCompile(`^\d+-[A-Za-z0-9._-]+\.log(\.gz)?$`)

// AtomicWriteFile writes data via temp file + rename in same directory and
// removes the temp file when either step fails.
func AtomicWriteFile(path string, data []byte, perm os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.tmp.%d.%d", path, os.Getpid(), time.Now().UnixNano())
	if err := os.WriteFile(tmp, data, perm); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func ReadTrim(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

// ParseKV parses simple key=value files (meta, lock/info, worktree).
func ParseKV(path string) map[string]string {
	m := map[string]string{}
	f, err := os.Open(path)
	if err != nil {
		return m
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := sc.Text()
		idx := strings.IndexByte(line, '=')
		if idx < 0 {
			continue
		}
		m[strings.TrimSpace(line[:idx])] = strings.TrimSpace(line[idx+1:])
	}
	return m
}

func MetaGet(dir, key string) string {
	return ParseKV(filepath.Join(dir, "meta"))[key]
}

func MetaWrite(dir, agent, session, cwd string) error {
	created := MetaGet(dir, "created")
	if created == "" {
		created = NowCompact()
	}
	content := fmt.Sprintf("agent=%s\nsession=%s\ncwd=%s\ncreated=%s\n", agent, session, cwd, created)
	return AtomicWriteFile(filepath.Join(dir, "meta"), []byte(content), 0o644)
}

func WtGet(dir, key string) string {
	return ParseKV(filepath.Join(dir, "worktree"))[key]
}

// RootTopicOf returns the parent topic if topic is a branch, otherwise topic itself.
// RootTopicOf walks parent links to the top-most ancestor topic (cycle-safe) so nested branches share one board.db.
func (c *Config) RootTopicOf(topic string) string {
	cur := topic
	seen := map[string]bool{}
	for cur != "" && !seen[cur] {
		seen[cur] = true
		p := ReadTrim(filepath.Join(c.TopicDir(cur), "parent"))
		if p == "" {
			return cur
		}
		cur = p
	}
	return cur
}

// TopicDepth returns the nesting depth of topic (0 for root, 1 for direct branch, 2 for grandchild, ...).
func (c *Config) TopicDepth(topic string) int {
	cur := topic
	seen := map[string]bool{}
	depth := 0
	for cur != "" && !seen[cur] {
		seen[cur] = true
		p := ReadTrim(filepath.Join(c.TopicDir(cur), "parent"))
		if p == "" {
			return depth
		}
		depth++
		cur = p
	}
	return depth
}

// Turns counts completed/started raw turn logs (NNN-agent.log and .log.gz) in $dir/raw/.
func Turns(dir string) int {
	entries, err := os.ReadDir(filepath.Join(dir, "raw"))
	if err != nil {
		return 0
	}
	n := 0
	for _, e := range entries {
		if !e.IsDir() && rawLogRe.MatchString(e.Name()) {
			n++
		}
	}
	return n
}

// AppendTranscript appends a turn entry formatted for peer-dashboard parseTranscript.
func AppendTranscript(dir, who, body string) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	var sb strings.Builder
	sb.WriteString("\n## ")
	sb.WriteString(NowCompact())
	sb.WriteString(" · ")
	sb.WriteString(who)
	sb.WriteString("\n\n")
	lines := strings.Split(strings.TrimRight(body, "\n"), "\n")
	for _, ln := range lines {
		if ln == "" {
			sb.WriteString(">\n")
		} else {
			sb.WriteString("> ")
			sb.WriteString(ln)
			sb.WriteByte('\n')
		}
	}
	f, err := os.OpenFile(filepath.Join(dir, "transcript.md"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = f.WriteString(sb.String())
	return err
}

// LastAnswer extracts the last response body written by agent in transcript.md.
func LastAnswer(dir, agent string) string {
	b, err := os.ReadFile(filepath.Join(dir, "transcript.md"))
	if err != nil {
		return ""
	}
	lines := strings.Split(string(b), "\n")
	suffix := " · " + agent
	lastIdx := -1
	for i, ln := range lines {
		if strings.HasPrefix(ln, "## ") && strings.HasSuffix(ln, suffix) {
			lastIdx = i
		}
	}
	if lastIdx < 0 {
		return ""
	}
	var out []string
	for i := lastIdx + 1; i < len(lines); i++ {
		ln := lines[i]
		if strings.HasPrefix(ln, "## ") {
			break
		}
		if strings.HasPrefix(ln, "> ") {
			out = append(out, strings.TrimPrefix(ln, "> "))
		} else if ln == ">" {
			out = append(out, "")
		}
	}
	return strings.TrimSpace(strings.Join(out, "\n"))
}

// GitMainTop resolves the main git repository root (mapping linked worktrees to main repo).
func GitMainTop(dir string) string {
	if dir == "" {
		return ""
	}
	if st, err := os.Stat(dir); err != nil || !st.IsDir() {
		return ""
	}
	out, err := exec.Command("git", "-C", dir, "rev-parse", "--git-common-dir").Output()
	if err != nil {
		return ""
	}
	common := strings.TrimSpace(string(out))
	if common == "" {
		return ""
	}
	if !filepath.IsAbs(common) {
		common = filepath.Join(dir, common)
	}
	common = filepath.Clean(common)
	if realC, err := filepath.EvalSymlinks(common); err == nil {
		common = realC
	}
	if filepath.Base(common) == ".git" {
		return filepath.Dir(common)
	}
	if top, err := exec.Command("git", "-C", dir, "rev-parse", "--show-toplevel").Output(); err == nil {
		t := strings.TrimSpace(string(top))
		if realT, err2 := filepath.EvalSymlinks(t); err2 == nil {
			return realT
		}
		return t
	}
	return ""
}

// CompactOneLine collapses whitespace and truncates safely by Unicode runes.
func CompactOneLine(s string, maxRunes int) string {
	one := strings.Join(strings.Fields(s), " ")
	if maxRunes <= 0 || utf8.RuneCountInString(one) <= maxRunes {
		return one
	}
	r := []rune(one)
	return string(r[:maxRunes])
}

// TailUTF8 returns the last maxRunes Unicode characters of s without splitting UTF-8.
func TailUTF8(s string, maxRunes int) string {
	if maxRunes <= 0 || utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	r := []rune(s)
	return string(r[len(r)-maxRunes:])
}

// StateRead loads state.json if present.
func StateRead(dir string) *TopicState {
	b, err := os.ReadFile(filepath.Join(dir, "state.json"))
	if err != nil {
		return nil
	}
	var st TopicState
	if json.Unmarshal(b, &st) != nil {
		return nil
	}
	return &st
}

// StateWrite atomically writes state.json compatible with peer-dashboard and peer.sh.
func StateWrite(dir, status string, lastRC int, goalHint, summary string) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	prev := StateRead(dir)
	meta := ParseKV(filepath.Join(dir, "meta"))
	lockInfo := ParseKV(filepath.Join(dir, "lock", "info"))
	wt := ParseKV(filepath.Join(dir, "worktree"))

	agent := meta["agent"]
	if agent == "" {
		agent = lockInfo["agent"]
	}
	if agent == "" && prev != nil {
		agent = prev.Agent
	}
	session := meta["session"]
	if session == "" && prev != nil {
		session = prev.Session
	}
	cwd := meta["cwd"]
	if cwd == "" {
		cwd = lockInfo["cwd"]
	}
	if cwd == "" && prev != nil {
		cwd = prev.CWD
	}

	project := wt["repo"]
	if project == "" && cwd != "" {
		project = GitMainTop(cwd)
	}
	if project == "" && cwd != "" {
		if realC, err := filepath.EvalSymlinks(cwd); err == nil {
			project = realC
		} else {
			project = cwd
		}
	}
	if project == "" && prev != nil {
		project = prev.Project
	}

	parent := ReadTrim(filepath.Join(dir, "parent"))
	taskTxt := ReadTrim(filepath.Join(dir, "task"))
	goal := ""
	if taskTxt != "" {
		goal = CompactOneLine(taskTxt, 200)
	} else if prev != nil && prev.Goal != "" {
		goal = prev.Goal
	} else if goalHint != "" {
		goal = CompactOneLine(goalHint, 200)
	}

	sum := CompactOneLine(summary, 300)
	if sum == "" && prev != nil {
		sum = prev.Summary
	}

	wtPath, wtBranch, wtBase := "", "", ""
	if wt["cleaned"] == "" {
		wtPath = wt["path"]
		wtBranch = wt["branch"]
		wtBase = wt["base_sha"]
	}

	fm := ParseKV(filepath.Join(dir, "fork_meta"))
	readonly := fm["readonly"] == "1" || ReadTrim(filepath.Join(dir, "readonly")) == "1"
	mode := fm["mode"]
	if wtPath != "" {
		mode = "worktree"
	} else if readonly && mode == "" {
		mode = "readonly"
	}

	st := TopicState{
		Topic:     filepath.Base(dir),
		Agent:     agent,
		Session:   session,
		CWD:       cwd,
		Project:   project,
		Parent:    parent,
		Worktree:  wtPath,
		Branch:    wtBranch,
		BaseSHA:   wtBase,
		Status:    status,
		LastRC:    lastRC,
		Turns:     Turns(dir),
		Readonly:  readonly,
		Mode:      mode,
		Goal:      goal,
		Summary:   sum,
		MergedAt:  ReadTrim(filepath.Join(dir, "merged")),
		ClosedAt:  ReadTrim(filepath.Join(dir, "closed")),
		UpdatedAt: NowISO(),
		Usage:     ReadUsageSummary(dir),
	}
	raw, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	return AtomicWriteFile(filepath.Join(dir, "state.json"), raw, 0o644)
}

// NewTopicName allocates a unique <agent>-YYYYMMDD-HHMMSS[-n] name.
func (c *Config) NewTopicName(agent string) string {
	base := fmt.Sprintf("%s-%s", agent, time.Now().Format("20060102-150405"))
	name := base
	for i := 2; ; i++ {
		if _, err := os.Stat(c.TopicDir(name)); os.IsNotExist(err) {
			return name
		}
		name = fmt.Sprintf("%s-%d", base, i)
	}
}

// ScopeActiveMainTopic returns the current main topic in scope (last agent or fallback priority).
func (c *Config) ScopeActiveMainTopic(scope string) string {
	if scope == "" {
		return ""
	}
	if last := ReadTrim(c.CurrentFile(scope, ".last")); last != "" {
		if t := ReadTrim(c.CurrentFile(scope, last)); t != "" {
			return t
		}
	}
	for _, ag := range AgentOrder {
		if t := ReadTrim(c.CurrentFile(scope, ag)); t != "" {
			return t
		}
	}
	return ""
}

// ListTopicDirs returns sorted topic directory names under $PEER_HOME/topics.
func (c *Config) ListTopicDirs() []string {
	entries, err := os.ReadDir(filepath.Join(c.PeerHome, "topics"))
	if err != nil {
		return nil
	}
	var out []string
	for _, e := range entries {
		if e.IsDir() {
			out = append(out, e.Name())
		}
	}
	sort.Strings(out)
	return out
}

// AppendUniqueLine appends line to file if not already present (exact line match).
func AppendUniqueLine(path, line string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	if b, err := os.ReadFile(path); err == nil {
		for _, ln := range strings.Split(string(b), "\n") {
			if ln == line {
				return nil
			}
		}
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = f.WriteString(line + "\n")
	return err
}

// ReadLines reads non-empty trimmed lines from path.
func ReadLines(path string) []string {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var out []string
	for _, ln := range strings.Split(string(b), "\n") {
		ln = strings.TrimSpace(ln)
		if ln != "" {
			out = append(out, ln)
		}
	}
	return out
}

// PIDStartTime inspects pid via ps (with deterministic LC_ALL=C and TZ=UTC) and
// returns its normalized immutable lstart string alongside liveness (zombie 'Z'
// counts as dead). Returns err != nil only when liveness cannot be determined.
func PIDStartTime(pid int) (string, bool, error) {
	if pid <= 0 {
		return "", false, nil
	}
	cmd := exec.Command("ps", "-o", "stat=,lstart=", "-p", strconv.Itoa(pid))
	env := os.Environ()
	filtered := make([]string, 0, len(env)+2)
	for _, kv := range env {
		if strings.HasPrefix(kv, "LC_") || strings.HasPrefix(kv, "LANG=") || strings.HasPrefix(kv, "TZ=") {
			continue
		}
		filtered = append(filtered, kv)
	}
	cmd.Env = append(filtered, "LC_ALL=C", "LANG=C", "TZ=UTC")
	out, err := cmd.Output()
	if err != nil {
		if kerr := syscall.Kill(pid, 0); errors.Is(kerr, syscall.ESRCH) {
			return "", false, nil
		} else if kerr != nil && !errors.Is(kerr, syscall.EPERM) {
			return "", false, nil
		}
		return "", false, err
	}
	fields := strings.Fields(string(out))
	if len(fields) == 0 || strings.HasPrefix(fields[0], "Z") {
		return "", false, nil
	}
	lstart := ""
	if len(fields) > 1 {
		lstart = strings.Join(fields[1:], " ")
	}
	return lstart, true, nil
}

// PIDAlive checks whether pid exists and is not a zombie ('Z').
func PIDAlive(pid int) bool {
	_, alive, err := PIDStartTime(pid)
	if err != nil {
		return true
	}
	return alive
}

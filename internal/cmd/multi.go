package cmd

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/exposir/agent-peer/internal/adapter"
	"github.com/exposir/agent-peer/internal/board"
	"github.com/exposir/agent-peer/internal/gitwt"
	"github.com/exposir/agent-peer/internal/proc"
	"github.com/exposir/agent-peer/internal/store"
)

// multiRunAsk is the internal seam through which spawn/discuss/verify invoke
// a topic turn. It delegates to App.runAsk in production and can be swapped
// out by tests to exercise scheduling, prompts, and failure paths without
// launching external agent CLIs.
var multiRunAsk = func(a *App, opts AskOpts) int {
	return a.runAsk(opts)
}

var (
	mvTopicRe   = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
	mvScopeRe   = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
	mvDigitsRe  = regexp.MustCompile(`^[0-9]+$`)
	mvHeaderRe  = regexp.MustCompile(`^(@@[A-Za-z0-9_-]+|@[a-z0-9][a-z0-9_-]*)([ \t]+\[[A-Za-z0-9_-]+\])?[ \t]*$`)
	mvUnsafeTag = regexp.MustCompile(`[^A-Za-z0-9_-]+`)
)

// ---------- shared helpers (mv-prefixed to stay disjoint from sibling cmd files) ----------

func mvCheckScope(scope string) error {
	if scope == "" || scope == "." || scope == ".." || !mvScopeRe.MatchString(scope) {
		return fmt.Errorf("作用域只能用字母、数字、点、下划线、连字符（不能是 . 或 ..）：%s", scope)
	}
	return nil
}

func mvCheckTopic(topic string) error {
	if topic == "" || topic == "." || topic == ".." || !mvTopicRe.MatchString(topic) {
		return fmt.Errorf("话题名只能用字母、数字、点、下划线、连字符（不能是 . 或 ..）：%s", topic)
	}
	return nil
}

func mvNeedVal(a *App, args []string, i *int, flag string) (string, bool) {
	if *i+1 >= len(args) || strings.HasPrefix(args[*i+1], "--") {
		a.errf("peer: %s 需要参数", flag)
		return "", false
	}
	*i = *i + 1
	return args[*i], true
}

func mvIsDigits(s string) bool { return mvDigitsRe.MatchString(s) }

func mvNormAgent(a *App, raw string) (string, bool) {
	ag, err := store.NormalizeAgent(raw)
	if err != nil {
		a.errf("peer: %s", err)
		return "", false
	}
	return ag, true
}

func mvCheckCLI(a *App, agent string) bool {
	if err := adapter.CheckCLI(agent); err != nil {
		a.errf("peer: %s", err)
		return false
	}
	return true
}

func mvCheckCWD(a *App, cwd string) bool {
	if err := store.CheckCWD(cwd); err != nil {
		a.errf("peer: %s", err)
		return false
	}
	return true
}

func mvFileExists(path string) bool {
	st, err := os.Stat(path)
	return err == nil && !st.IsDir()
}

func mvDirExists(path string) bool {
	st, err := os.Stat(path)
	return err == nil && st.IsDir()
}

func mvAppendLine(path, line string) {
	_ = os.MkdirAll(filepath.Dir(path), 0o755)
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = f.WriteString(line + "\n")
}

func mvWriteFile(path, content string) {
	_ = os.MkdirAll(filepath.Dir(path), 0o755)
	_ = os.WriteFile(path, []byte(content), 0o644)
}

func mvTimestampCompact() string { return time.Now().Format("20060102-150405") }

func mvNowText() string { return time.Now().Format("2006-01-02 15:04:05 MST") }

func mvTrimTrailingNewlines(s string) string { return strings.TrimRight(s, "\n") }

func mvTailBytes(s string, n int) string {
	if n <= 0 || len(s) <= n {
		return s
	}
	return s[len(s)-n:]
}

func mvHeadN(s string, n int) string {
	lines := strings.Split(s, "\n")
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	if len(lines) > n {
		lines = lines[:n]
	}
	if len(lines) == 0 {
		return ""
	}
	return strings.Join(lines, "\n") + "\n"
}

func mvSafeTag(tag, fallback string) string {
	safe := mvUnsafeTag.ReplaceAllString(tag, "-")
	safe = strings.Trim(safe, "-")
	if safe == "" {
		return fallback
	}
	return safe
}

func mvSplitLines(raw string) []string {
	raw = strings.ReplaceAll(raw, "\r\n", "\n")
	lines := strings.Split(raw, "\n")
	for i := range lines {
		lines[i] = strings.TrimSuffix(lines[i], "\r")
	}
	return lines
}

func mvParseHeader(line string) (string, string, bool) {
	m := mvHeaderRe.FindStringSubmatch(line)
	if m == nil {
		return "", "", false
	}
	raw := m[1]
	tag := strings.TrimPrefix(raw, "@@")
	if tag == raw {
		tag = strings.TrimPrefix(raw, "@")
	}
	ag := ""
	if m[2] != "" {
		b := strings.TrimSpace(m[2])
		b = strings.TrimPrefix(b, "[")
		b = strings.TrimSuffix(b, "]")
		ag = strings.TrimSpace(b)
	}
	return tag, ag, true
}

func mvPeerSetting(a *App, key, envKey string) string {
	if v := os.Getenv(envKey); v != "" {
		return v
	}
	return a.Cfg.ConfigGet(key)
}

func mvStaggerSeconds(envName string, def float64) float64 {
	v := strings.TrimSpace(os.Getenv(envName))
	if v == "" {
		return def
	}
	f, err := strconv.ParseFloat(v, 64)
	if err != nil {
		return def
	}
	return f
}

func mvSleepStagger(sec float64) {
	if sec <= 0 {
		return
	}
	time.Sleep(time.Duration(sec * float64(time.Second)))
}

func mvBoardAppend(a *App, root, fromLbl, topic, kind, text string) int {
	rdir := a.topicDir(root)
	if !mvDirExists(rdir) {
		return 0
	}
	p, err := board.AppendPost(rdir, fromLbl, topic, kind, text, nil, nil)
	if err != nil {
		return 0
	}
	return p.Seq
}

func mvBoardReadText(pdir string, opts board.ReadOpts) string {
	res, err := board.Read(pdir, opts)
	if err != nil {
		return ""
	}
	return board.FormatRead(res, opts)
}

func mvTaskListText(pdir string) string {
	counts, tasks, err := board.TaskList(pdir, "", nil, "")
	if err != nil {
		return ""
	}
	return board.FormatTaskList(filepath.Base(filepath.Clean(pdir)), counts, tasks)
}

type mvStatsJSONPayload struct {
	Topic       string         `json:"topic"`
	Head        int            `json:"head"`
	Posts       int            `json:"posts"`
	Kinds       map[string]int `json:"kinds"`
	Tasks       map[string]int `json:"tasks"`
	Converged   bool           `json:"converged"`
	ConvergeSeq *int           `json:"converge_seq"`
}

func mvStatsJSON(st board.Stats) string {
	kinds := st.Kinds
	if kinds == nil {
		kinds = map[string]int{}
	}
	tasks := st.Tasks
	if tasks == nil {
		tasks = map[string]int{}
	}
	b, err := json.Marshal(mvStatsJSONPayload{
		Topic:       st.Topic,
		Head:        st.Head,
		Posts:       st.Posts,
		Kinds:       kinds,
		Tasks:       tasks,
		Converged:   st.Converged,
		ConvergeSeq: st.ConvergeSeq,
	})
	if err != nil {
		return "{}"
	}
	return string(b)
}

func mvEnvNoBytecode() []string {
	env := os.Environ()
	out := make([]string, 0, len(env)+1)
	replaced := false
	for _, e := range env {
		if strings.HasPrefix(e, "PYTHONDONTWRITEBYTECODE=") {
			out = append(out, "PYTHONDONTWRITEBYTECODE=1")
			replaced = true
		} else {
			out = append(out, e)
		}
	}
	if !replaced {
		out = append(out, "PYTHONDONTWRITEBYTECODE=1")
	}
	return out
}

// mvRunShellCommand runs cmd in cwd via bash (-lc when login is true), merging
// stdout/stderr like the shell's `2>&1` command substitution.
func mvRunShellCommand(cwd, cmd string, login bool) (string, int) {
	flag := "-c"
	if login {
		flag = "-lc"
	}
	c := exec.Command("bash", flag, cmd)
	c.Dir = cwd
	c.Env = mvEnvNoBytecode()
	out, err := c.CombinedOutput()
	rc := 0
	if err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			rc = ee.ExitCode()
		} else {
			rc = 1
		}
	}
	return mvTrimTrailingNewlines(string(out)), rc
}

func mvGit(dir string, args ...string) (string, error) {
	cmdArgs := append([]string{"-C", dir}, args...)
	out, err := exec.Command("git", cmdArgs...).Output()
	return string(out), err
}

func mvGitOK(dir string, args ...string) bool {
	cmdArgs := append([]string{"-C", dir}, args...)
	return exec.Command("git", cmdArgs...).Run() == nil
}

func mvIsGitRepo(dir string) bool {
	return mvGitOK(dir, "rev-parse", "--git-dir")
}

// mvWorkerApp isolates each concurrent worker's LockManager and config so a
// worker's release/cleanup can never touch another worker's topic locks.
func mvWorkerApp(a *App, maxParallel int, out, err io.Writer) *App {
	cfg := *a.Cfg
	if maxParallel > 0 {
		cfg.MaxParallel = maxParallel
	}
	return &App{
		Cfg:    &cfg,
		Stdin:  a.Stdin,
		Stdout: out,
		Stderr: err,
		LM:     store.NewLockManager(),
	}
}

// mvSignalContext creates a cancellable context that triggers on SIGTERM/SIGINT/SIGHUP.
// Workers receive ctx cancellation so each ExecWithTimeout can cleanly reap its child
// session, write state.json=interrupted, and release locks; a 5s watchdog forces cleanup
// and exit 143 only if graceful teardown stalls.
func mvSignalContext(a *App, dirsFn func() []string) (context.Context, func()) {
	ctx, cancel := context.WithCancel(context.Background())
	ch := make(chan os.Signal, 2)
	signal.Notify(ch, syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP)
	done := make(chan struct{})
	var once sync.Once
	go func() {
		select {
		case <-ch:
			cancel()
			select {
			case <-done:
				return
			case <-time.After(5 * time.Second):
				myPID := strconv.Itoa(os.Getpid())
				for _, d := range dirsFn() {
					lockDir := filepath.Join(d, "lock")
					if mvDirExists(lockDir) {
						proc.ReapStale(lockDir, a.Cfg.RoundsDir(), io.Discard)
					}
					if store.ReadTrim(filepath.Join(lockDir, "pid")) == myPID {
						_ = os.RemoveAll(lockDir)
					}
				}
				a.LM.ReleaseAll()
				os.Exit(143)
			}
		case <-done:
			signal.Stop(ch)
		}
	}()
	return ctx, func() {
		once.Do(func() {
			signal.Stop(ch)
			close(done)
			cancel()
		})
	}
}

// ---------- spawn ----------

type mvSpawnBlock struct {
	tag     string
	agent   string
	body    string
	safeTag string
}

type mvSpawnParsed struct {
	preamble string
	blocks   []mvSpawnBlock
}

func mvParseSpawnInput(raw string) (*mvSpawnParsed, error) {
	lines := mvSplitLines(raw)
	var preambleParts []string
	var blocks []mvSpawnBlock
	curTag := ""
	curAg := ""
	inBlock := false
	var curLines []string

	flush := func() error {
		if !inBlock {
			return nil
		}
		body := strings.TrimSpace(strings.Join(curLines, "\n"))
		if curTag == "preamble" {
			if body != "" {
				preambleParts = append(preambleParts, body)
			}
		} else {
			if body == "" {
				return fmt.Errorf("spawn 子任务 @%s 内容为空", curTag)
			}
			blocks = append(blocks, mvSpawnBlock{tag: curTag, agent: curAg, body: body})
		}
		curTag, curAg, curLines, inBlock = "", "", nil, false
		return nil
	}

	for _, line := range lines {
		if tag, ag, ok := mvParseHeader(line); ok {
			if err := flush(); err != nil {
				return nil, err
			}
			if strings.ToLower(tag) == "preamble" {
				if ag != "" {
					return nil, fmt.Errorf("@preamble 不能指定 agent")
				}
				curTag = "preamble"
			} else {
				curTag, curAg = tag, ag
			}
			curLines = nil
			inBlock = true
			continue
		}
		if !inBlock {
			if strings.TrimSpace(line) != "" {
				return nil, fmt.Errorf("spawn 输入需以 @标签（可选首块 @preamble）分块列出各路子任务")
			}
			continue
		}
		curLines = append(curLines, line)
	}
	if err := flush(); err != nil {
		return nil, err
	}
	if len(blocks) == 0 {
		return nil, fmt.Errorf("spawn 至少需要 1 个 @标签 子任务块")
	}
	if len(blocks) > 100 {
		return nil, fmt.Errorf("spawn 单批最多 100 路（当前 %d 路）", len(blocks))
	}
	for i := range blocks {
		blocks[i].safeTag = mvSafeTag(blocks[i].tag, fmt.Sprintf("s%d", i+1))
	}
	return &mvSpawnParsed{
		preamble: strings.Join(preambleParts, "\n\n"),
		blocks:   blocks,
	}, nil
}

func mvSpawnAdaptModel(ag, raw string) string {
	if raw == "" {
		return ""
	}
	base := raw
	eff := ""
	if idx := strings.IndexByte(raw, '#'); idx >= 0 {
		base = raw[:idx]
		eff = raw[idx+1:]
	}
	prov := ""
	core := base
	if idx := strings.IndexByte(core, ':'); idx >= 0 {
		prov = core[:idx]
		core = core[idx+1:]
	}
	core = strings.TrimSuffix(core, "[1m]")
	if core == "deepseek1214" || core == "group/deepseek1214" {
		if eff == "" {
			eff = "max"
		}
		switch ag {
		case "dst":
			if prov == "" {
				prov = "magpie"
			}
			return prov + ":group/deepseek1214#" + eff
		case "claude":
			return "group/deepseek1214[1m]#" + eff
		case "codex":
			return "group/deepseek1214#" + eff
		default:
			return "group/deepseek1214"
		}
	}
	return raw
}

func mvSpawnModelForAgent(a *App, ag, explicit string) string {
	raw := explicit
	if raw == "" {
		upper := strings.ToUpper(ag)
		raw = mvPeerSetting(a, "spawn_"+ag+"_model", "PEER_SPAWN_"+upper+"_MODEL")
		if raw == "" {
			raw = mvPeerSetting(a, "spawn_model", "PEER_SPAWN_MODEL")
			if raw == "" {
				raw = "deepseek1214"
			}
		}
	}
	return mvSpawnAdaptModel(ag, raw)
}

func mvSpawnPrompt(idx, k int, from, tag, preamble, tbody string) string {
	pre := preamble
	if pre == "" {
		pre = "只读排查与资料核实，只摆核实过的事实与证据。"
	}
	var sb strings.Builder
	fmt.Fprintf(&sb, "[广度探路分支 %d/%d] 你在一个独立的只读会话里负责主话题 %s 的第 %d/%d 路调查方向（标签：%s）。严禁修改、创建或删除工作区文件；不要反问用户。\n\n", idx, k, from, idx, k, tag)
	fmt.Fprintf(&sb, "## 公共背景与边界\n\n%s\n\n", pre)
	fmt.Fprintf(&sb, "## 本路专属任务\n\n%s", tbody)
	if !strings.Contains(preamble, "输出要求") && !strings.Contains(preamble, "输出格式") && !strings.Contains(preamble, "四格输出") {
		sb.WriteString("\n\n## 输出要求\n\n控制在 350 字以内，直接给出：核心方案或发现、关键证据（文件路径:行号、命令输出或明确出处链接）、适用前提与已知局限；未核实的明确标「未证实」。")
	}
	sb.WriteString("\n")
	return sb.String()
}

func mvTailLinesPrefixed(s string, n int, prefix string) string {
	if s == "" {
		return ""
	}
	trimmed := strings.TrimRight(s, "\n")
	if trimmed == "" {
		return ""
	}
	lines := strings.Split(trimmed, "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	var sb strings.Builder
	for _, ln := range lines {
		sb.WriteString(prefix)
		sb.WriteString(ln)
		sb.WriteByte('\n')
	}
	return sb.String()
}

func (a *App) cmdSpawn(args []string) int {
	singleAgent := ""
	mixSpec, optN, optParallel, optTimeout := "", "", "", ""
	scope := store.DefaultScope()
	from, cwd, model := "", "", ""
	forceAnchor, offline := false, false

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
		case "--mix":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			mixSpec = v
		case "-n", "--count":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			optN = v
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
		case "--model":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			model = v
		case "--anchor":
			forceAnchor = true
		case "--offline":
			offline = true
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
	if singleAgent != "" && mixSpec != "" {
		a.errf("peer: spawn 不能同时指定单个 agent（%s）和 --mix", singleAgent)
		return 1
	}
	if from != "" && forceAnchor {
		a.errf("peer: spawn 不能同时指定 --from 和 --anchor")
		return 1
	}
	if optN != "" {
		if !mvIsDigits(optN) {
			a.errf("peer: -n 路数必须是 1..50 的整数：%s", optN)
			return 1
		}
		n, err := strconv.Atoi(optN)
		if err != nil || n < 1 || n > 50 {
			a.errf("peer: -n 路数必须是 1..50 的整数：%s", optN)
			return 1
		}
	}
	if optParallel == "" {
		optParallel = mvPeerSetting(a, "spawn_parallel", "PEER_SPAWN_PARALLEL")
		if optParallel == "" {
			optParallel = "20"
		}
	}
	if !mvIsDigits(optParallel) || func() bool { n, err := strconv.Atoi(optParallel); return err != nil || n < 1 }() {
		a.errf("peer: --parallel 必须是正整数：%s", optParallel)
		return 1
	}
	if optTimeout == "" {
		optTimeout = mvPeerSetting(a, "spawn_timeout", "PEER_SPAWN_TIMEOUT")
		if optTimeout == "" {
			optTimeout = "600"
		}
	}
	if !mvIsDigits(optTimeout) || func() bool { n, err := strconv.Atoi(optTimeout); return err != nil || n < 1 }() {
		a.errf("peer: --timeout 必须是正整数：%s", optTimeout)
		return 1
	}
	if cwd != "" && !mvCheckCWD(a, cwd) {
		return 1
	}
	parallelN, _ := strconv.Atoi(optParallel)
	timeoutN, _ := strconv.Atoi(optTimeout)

	// Build interleaved slot pool.
	var slotPool []string
	if singleAgent != "" {
		slotPool = []string{singleAgent}
	} else {
		if mixSpec == "" {
			mixSpec = mvPeerSetting(a, "spawn_mix", "PEER_SPAWN_MIX")
			if mixSpec == "" {
				mixSpec = "claude:15"
			}
		}
		var mixAgents []string
		var mixCounts []int
		rest := mixSpec + ","
		for rest != "" {
			idx := strings.Index(rest, ",")
			pair := rest[:idx]
			rest = rest[idx+1:]
			if strings.TrimSpace(pair) == "" {
				continue
			}
			colon := strings.Index(pair, ":")
			if colon < 0 {
				a.errf("peer: --mix 格式应为 agent:数量（逗号分隔，如 dst:5,claude:5,codex:5）：%s", pair)
				return 1
			}
			rawAg := pair[:colon]
			cntStr := pair[colon+1:]
			norm, ok := mvNormAgent(a, rawAg)
			if !ok {
				return 1
			}
			if !mvIsDigits(cntStr) {
				a.errf("peer: --mix 数量必须是正整数：%s", pair)
				return 1
			}
			cnt, err := strconv.Atoi(cntStr)
			if err != nil || cnt < 1 {
				a.errf("peer: --mix 数量必须是正整数：%s", pair)
				return 1
			}
			mixAgents = append(mixAgents, norm)
			mixCounts = append(mixCounts, cnt)
		}
		if len(mixAgents) == 0 {
			a.errf("peer: --mix 不能为空")
			return 1
		}
		for {
			rem := false
			for idx := range mixAgents {
				if mixCounts[idx] > 0 {
					slotPool = append(slotPool, mixAgents[idx])
					mixCounts[idx]--
					if mixCounts[idx] > 0 {
						rem = true
					}
				}
			}
			if !rem {
				break
			}
		}
	}

	rawIn := a.readAllStdin()
	if strings.TrimSpace(rawIn) == "" {
		a.errf("peer: 消息为空（从 stdin 传入，例如 heredoc）")
		return 1
	}
	parsed, err := mvParseSpawnInput(rawIn)
	if err != nil {
		a.errf("peer: %s", err)
		return 1
	}
	k := len(parsed.blocks)
	if optN != "" {
		wantN, _ := strconv.Atoi(optN)
		if k != wantN {
			a.errf("peer: spawn 指定了 -n %s，但输入包含 %d 个子任务块", optN, k)
			return 1
		}
	}

	taskTags := make([]string, k)
	taskAgents := make([]string, k)
	taskModels := make([]string, k)
	for i, blk := range parsed.blocks {
		taskTags[i] = blk.safeTag
		ag := ""
		if blk.agent != "" {
			norm, ok := mvNormAgent(a, blk.agent)
			if !ok {
				return 1
			}
			ag = norm
		} else {
			ag = slotPool[i%len(slotPool)]
		}
		if !mvCheckCLI(a, ag) {
			return 1
		}
		taskAgents[i] = ag
		taskModels[i] = mvSpawnModelForAgent(a, ag, model)
	}

	pdir := ""
	isAnchor := false
	if !forceAnchor && from == "" {
		from = a.Cfg.ScopeActiveMainTopic(scope)
	}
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
			a.errf("peer: %s 本身是分支，从主话题分出：--from %s", from, parent)
			return 1
		}
		if cwd == "" {
			cwd = store.MetaGet(pdir, "cwd")
		}
	} else {
		base := "spawn-" + mvTimestampCompact()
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
		_ = store.MetaWrite(pdir, taskAgents[0], "anchor", cwd)
		_ = store.AppendUniqueLine(a.Cfg.CurrentFile(scope, ".topics"), from)
		isAnchor = true
	}
	if !mvCheckCWD(a, cwd) {
		return 1
	}

	var mixParts []string
	for _, uag := range store.AgentOrder {
		cnt := 0
		for _, ag := range taskAgents {
			if ag == uag {
				cnt++
			}
		}
		if cnt > 0 {
			mixParts = append(mixParts, fmt.Sprintf("%s×%d", uag, cnt))
		}
	}
	mixSummary := strings.Join(mixParts, ", ")
	if isAnchor {
		body := fmt.Sprintf("[广度探路] 新建聚合锚点 %s：共 %d 路（%s）", from, k, mixSummary)
		if parsed.preamble != "" {
			body += "\n\n" + parsed.preamble
		}
		_ = store.AppendTranscript(pdir, store.PeerFrom()+" → spawn", body)
	}

	branchNames := make([]string, 0, k)
	branchDirs := make([]string, 0, k)
	prompts := make([]string, k)
	n := 1
	for i := 0; i < k; i++ {
		var b string
		for {
			b = fmt.Sprintf("%s.b%d-%s", from, n, taskTags[i])
			if !mvDirExists(a.topicDir(b)) {
				break
			}
			n++
		}
		n++
		bdir := a.topicDir(b)
		_ = os.MkdirAll(bdir, 0o755)
		_ = os.WriteFile(filepath.Join(bdir, "parent"), []byte(from+"\n"), 0o644)
		_ = os.WriteFile(filepath.Join(bdir, "task"), []byte(parsed.blocks[i].body+"\n"), 0o644)
		mvAppendLine(filepath.Join(pdir, "branches"), b)
		branchNames = append(branchNames, b)
		branchDirs = append(branchDirs, bdir)
		prompts[i] = mvSpawnPrompt(i+1, k, from, taskTags[i], parsed.preamble, parsed.blocks[i].body)
	}

	a.errf("[peer] spawn 启动：主话题=%s 共 %d 路（%s），并发上限=%d，单路超时=%ss", from, k, mixSummary, parallelN, optTimeout)
	sigCtx, stopTrap := mvSignalContext(a, func() []string { return branchDirs })
	defer stopTrap()

	outs := make([]string, k)
	errsOut := make([]string, k)
	wrcs := make([]int, k)
	sem := make(chan struct{}, parallelN)
	var wg sync.WaitGroup
	stagger := mvStaggerSeconds("PEER_SPAWN_STAGGER", 0.15)
	workerOffline := offline || os.Getenv("PEER_OFFLINE") != ""
	for i := 0; i < k; i++ {
		if sigCtx.Err() != nil {
			break
		}
		i := i
		wg.Add(1)
		go func() {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
			case <-sigCtx.Done():
				wrcs[i] = 143
				return
			}
			defer func() { <-sem }()
			var ob, eb bytes.Buffer
			wa := mvWorkerApp(a, parallelN, &ob, &eb)
			rc := multiRunAsk(wa, AskOpts{
				Ctx:        sigCtx,
				Topic:      branchNames[i],
				Agent:      taskAgents[i],
				Scope:      scope,
				CWD:        cwd,
				Model:      taskModels[i],
				Readonly:   true,
				Offline:    workerOffline,
				Msg:        prompts[i],
				TimeoutSec: timeoutN,
				Out:        &ob,
				Err:        &eb,
			})
			outs[i] = ob.String()
			errsOut[i] = eb.String()
			wrcs[i] = rc
		}()
		if i < k-1 {
			mvSleepStagger(stagger)
		}
	}
	wg.Wait()
	interrupted := sigCtx.Err() != nil
	stopTrap()
	if interrupted {
		return 143
	}

	okCnt, failCnt := 0, 0
	firstErrRC := 2
	for i := 0; i < k; i++ {
		if wrcs[i] == 0 {
			okCnt++
		} else {
			failCnt++
			if failCnt == 1 {
				firstErrRC = wrcs[i]
			}
		}
	}

	base := filepath.Join(pdir, "spawn-"+mvTimestampCompact())
	reportFile := base + ".md"
	repI := 1
	for mvFileExists(reportFile) {
		repI++
		reportFile = fmt.Sprintf("%s-%d.md", base, repI)
	}

	var sb strings.Builder
	fmt.Fprintf(&sb, "# Spawn 汇总：主话题=%s 成功=%d/%d（%s）\n", from, okCnt, k, mixSummary)
	fmt.Fprintf(&sb, "汇总文件：%s\n", reportFile)
	fmt.Fprintf(&sb, "分支列表：%s\n\n", strings.Join(branchNames, " "))
	for i := 0; i < k; i++ {
		modelSuffix := ""
		if taskModels[i] != "" {
			modelSuffix = " · " + taskModels[i]
		}
		if wrcs[i] == 0 {
			fmt.Fprintf(&sb, "## [%d/%d] %s（%s%s · 成功）\n\n", i+1, k, branchNames[i], taskAgents[i], modelSuffix)
			sb.WriteString(outs[i])
			sb.WriteString("\n")
		} else {
			fmt.Fprintf(&sb, "## [%d/%d] %s（%s%s · 失败 rc=%d）\n\n", i+1, k, branchNames[i], taskAgents[i], modelSuffix, wrcs[i])
			sb.WriteString(mvTailLinesPrefixed(errsOut[i], 5, "  "))
			sb.WriteString("\n")
		}
	}
	reportContent := sb.String()
	mvWriteFile(reportFile, reportContent)
	a.errf("[peer] spawn 完成：主话题=%s 成功=%d/%d 失败=%d 汇总=%s", from, okCnt, k, failCnt, reportFile)
	_, _ = io.WriteString(a.Stdout, reportContent)
	if okCnt == 0 {
		return firstErrRC
	}
	return 0
}

// ---------- discuss ----------

type mvRoleSpec struct {
	tag     string
	pinAg   string
	body    string
	safeTag string
	agent   string
}

type mvDiscussCtx struct {
	a              *App
	sigCtx         context.Context
	asyncDeadline  time.Time     // optional override for tests; defaults to start + optTimeout*optRounds
	minAsyncRemain time.Duration // minimum remaining wall time to start a new async turn
	from           string
	pdir           string
	cwd            string
	scope          string
	preamble       string
	k              int
	optRounds      int
	optTimeout     int
	effParallel    int
	verifyCmd      string
	model          string
	readonly       bool
	offline        bool
	branches       []mvDiscBranch
}

type mvDiscBranch struct {
	name   string
	dir    string
	cwd    string
	tag    string
	role   string
	agent  string
	wtNote string
}

type mvDiscussRun struct {
	waveLog        string
	convergedRound int
	convergedLabel string
	finalVerifyOut string
	finalVerifyRC  *int
}

func mvParseDiscussInput(raw string, wantN int) (string, []mvRoleSpec, error) {
	lines := mvSplitLines(raw)
	hasBlocks := false
	for _, ln := range lines {
		if _, _, ok := mvParseHeader(ln); ok {
			hasBlocks = true
			break
		}
	}
	var preambleParts []string
	var roles []mvRoleSpec
	if hasBlocks {
		curTag := ""
		curAg := ""
		inBlock := false
		var curLines []string
		flush := func() {
			if !inBlock {
				return
			}
			body := strings.TrimSpace(strings.Join(curLines, "\n"))
			if curTag == "preamble" {
				if body != "" {
					preambleParts = append(preambleParts, body)
				}
			} else if body != "" {
				roles = append(roles, mvRoleSpec{tag: curTag, pinAg: curAg, body: body})
			}
			curTag, curAg, curLines, inBlock = "", "", nil, false
		}
		for _, line := range lines {
			if tag, ag, ok := mvParseHeader(line); ok {
				flush()
				if strings.ToLower(tag) == "preamble" {
					curTag, curAg = "preamble", ""
				} else {
					curTag, curAg = tag, ag
				}
				curLines = nil
				inBlock = true
				continue
			}
			if !inBlock {
				if strings.TrimSpace(line) != "" {
					preambleParts = append(preambleParts, strings.TrimSpace(line))
				}
			} else {
				curLines = append(curLines, line)
			}
		}
		flush()
		if wantN > 0 {
			if len(roles) > wantN {
				return "", nil, fmt.Errorf("discuss 指定了 -n %d，但输入包含 %d 个 @角色块", wantN, len(roles))
			}
			idx := len(roles) + 1
			for len(roles) < wantN {
				roles = append(roles, mvRoleSpec{
					tag:  fmt.Sprintf("p%02d", idx),
					body: fmt.Sprintf("第 %d/%d 号独立成员。", idx, wantN),
				})
				idx++
			}
		} else if len(roles) == 0 {
			wantN = 6
			for idx := 1; idx <= wantN; idx++ {
				roles = append(roles, mvRoleSpec{
					tag:  fmt.Sprintf("p%02d", idx),
					body: fmt.Sprintf("第 %d/%d 号独立成员。", idx, wantN),
				})
			}
		}
	} else {
		preambleParts = append(preambleParts, strings.TrimSpace(raw))
		total := wantN
		if total <= 0 {
			total = 6
		}
		for idx := 1; idx <= total; idx++ {
			roles = append(roles, mvRoleSpec{
				tag:  fmt.Sprintf("p%02d", idx),
				body: fmt.Sprintf("第 %d/%d 号独立成员。", idx, total),
			})
		}
	}
	if len(roles) < 2 || len(roles) > 100 {
		return "", nil, fmt.Errorf("discuss 路数需在 2-100 之间（当前 %d）", len(roles))
	}
	var preParts []string
	for _, p := range preambleParts {
		if p != "" {
			preParts = append(preParts, p)
		}
	}
	preamble := strings.TrimSpace(strings.Join(preParts, "\n\n"))
	for i := range roles {
		roles[i].safeTag = mvSafeTag(roles[i].tag, fmt.Sprintf("p%02d", i+1))
	}
	return preamble, roles, nil
}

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
		"  - 任务池（原子抢单、支持 `--verify-cmd` 硬门禁）：`bash \"$PEER_BIN\" task list|add|claim|split|done|refute`\n"+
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

func mvDiscussAsyncPromptText(iter, rounds int, from, b, tag, role, preamble string, k int, task board.Task, prevHead, curHead int, delta, taskSnap, wtNote string, remaining int, verifyCmd string) string {
	var sb strings.Builder
	fmt.Fprintf(&sb, "[多路黑板协作 · 异步任务池 第 %d/%d 轮] 你是持久化成员 %s（%s），已认领任务 T#%d：%s，与另外 %d 个独立 Agent 共享同一张 SQLite 看板（主话题：%s）。不要反问用户。\n\n", iter, rounds, b, tag, task.ID, task.Title, k-1, from)
	fmt.Fprintf(&sb, "## 目标\n\n%s\n\n", preamble)
	fmt.Fprintf(&sb, "## 你的角色（%s）\n\n%s\n\n", tag, role)
	if task.Body != "" {
		fmt.Fprintf(&sb, "## 当前认领任务 T#%d（%s）\n\n%s\n\n", task.ID, task.Title, task.Body)
	} else {
		fmt.Fprintf(&sb, "## 当前认领任务 T#%d（%s）\n\n", task.ID, task.Title)
	}
	sb.WriteString("## 可用工具与物理边界\n\n")
	sb.WriteString(mvDiscussToolBlock(wtNote, tag, remaining, verifyCmd))
	sb.WriteString("- 完成任务后请调用 `bash \"$PEER_BIN\" task done|prove T#" + strconv.Itoa(task.ID) + "`；若未调用，协调方会自动记录进度。\n\n")
	fmt.Fprintf(&sb, "## 最新看板动态（自 #%d，当前 head=#%d）\n\n%s\n\n", prevHead, curHead, delta)
	fmt.Fprintf(&sb, "## 当前任务池\n\n%s\n", taskSnap)
	return sb.String()
}

func (a *App) cmdDiscuss(args []string) int {
	singleAgent := ""
	optN := ""
	optRounds := "3"
	optParallel := ""
	optTimeout := strconv.Itoa(a.Cfg.DiscussTimeout)
	if a.Cfg.DiscussTimeout <= 0 {
		optTimeout = "600"
	}
	scope := store.DefaultScope()
	from, cwd, model := "", "", ""
	readonly, offline, useWorktree, baseRef, verifyCmd, asyncMode := false, false, false, "", "", false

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
		case "--model":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			model = v
		case "--async":
			asyncMode = true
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
	if baseRef != "" && !useWorktree {
		a.errf("peer: --base 必须配合 --worktree 使用")
		return 1
	}

	ag := singleAgent
	if ag == "" {
		var err error
		ag, err = adapter.DefaultAgent()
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
	wantN := 0
	if optN != "" {
		wantN, _ = strconv.Atoi(optN)
	}
	roundsN, _ := strconv.Atoi(optRounds)
	timeoutN, _ := strconv.Atoi(optTimeout)
	preamble, roles, err := mvParseDiscussInput(rawIn, wantN)
	if err != nil {
		a.errf("peer: %s", err)
		return 1
	}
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
	if useWorktree {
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
		mvAppendLine(filepath.Join(pdir, "branches"), b)
		bcwd := cwd
		wtNote := ""
		if useWorktree {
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
		branches = append(branches, mvDiscBranch{
			name: b, dir: bdir, cwd: bcwd, tag: role.safeTag, role: role.body, agent: role.agent, wtNote: wtNote,
		})
		round1Prompts[i] = mvDiscussRound1(i+1, k, roundsN, from, b, role.safeTag, role.body, preamble, wtNote, timeoutN, verifyCmd)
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
		a:           a,
		sigCtx:      sigCtx,
		from:        from,
		pdir:        pdir,
		cwd:         cwd,
		scope:       scope,
		preamble:    preamble,
		k:           k,
		optRounds:   roundsN,
		optTimeout:  timeoutN,
		effParallel: effParallel,
		verifyCmd:   verifyCmd,
		model:       model,
		readonly:    readonly || os.Getenv("PEER_READONLY") != "",
		offline:     offline || os.Getenv("PEER_OFFLINE") != "",
		branches:    branches,
	}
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

func (c *mvDiscussCtx) runSync(contractSeq int, round1Prompts []string) mvDiscussRun {
	a := c.a
	var waveLines []string
	prevHead := contractSeq
	if st, err := board.GetStats(c.pdir, 0); err == nil {
		prevHead = st.Head
	}
	curHead := prevHead
	convergedRound := 0
	round := 1
	for round <= c.optRounds {
		t0 := time.Now()
		prompts := make([]string, c.k)
		if round > 1 {
			stats, serr := board.GetStats(c.pdir, contractSeq)
			if serr == nil && stats.Converged {
				if c.verifyCmd != "" {
					vout, vrc := mvRunShellCommand(c.cwd, c.verifyCmd, true)
					if vrc == 0 {
						mvBoardAppend(a, c.from, "discuss-verify", c.from, "verify", fmt.Sprintf("PASS（第 %d 轮后收敛验证通过）：%s", round-1, vout))
						convergedRound = round - 1
						a.errf("[peer] discuss 在第 %d 轮达成收敛并通过验证命令", convergedRound)
						break
					}
					mvBoardAppend(a, c.from, "discuss-verify", c.from, "verify", fmt.Sprintf("FAIL（第 %d 轮收敛未通过验证 rc=%d，继续第 %d 轮）：%s", round-1, vrc, round, vout))
				} else {
					convergedRound = round - 1
					a.errf("[peer] discuss 在第 %d 轮收到收敛信号，提前结束", convergedRound)
					break
				}
			}
			if serr == nil {
				curHead = stats.Head
			} else {
				curHead = prevHead
			}
			delta := mvBoardReadText(c.pdir, board.ReadOpts{Since: prevHead, Compact: true, MaxChars: 12000})
			taskSnap := mvTaskListText(c.pdir)
			nextPrev := curHead
			for i := 0; i < c.k; i++ {
				prompts[i] = mvDiscussRoundN(round, c.optRounds, c.branches[i].name, c.branches[i].tag, prevHead, curHead, delta, taskSnap, c.optTimeout, c.verifyCmd)
			}
			prevHead = nextPrev
		} else {
			copy(prompts, round1Prompts)
		}

		a.errf("[peer] discuss 第 %d/%d 轮派出 %d 路并发...", round, c.optRounds, c.k)
		wrcs := make([]int, c.k)
		sem := make(chan struct{}, c.effParallel)
		var wg sync.WaitGroup
		stagger := mvStaggerSeconds("PEER_DISCUSS_STAGGER", 0.08)
		for i := 0; i < c.k; i++ {
			if c.sigCtx != nil && c.sigCtx.Err() != nil {
				break
			}
			i := i
			br := c.branches[i]
			agentArg := ""
			if !mvFileExists(filepath.Join(br.dir, "meta")) {
				agentArg = br.agent
			}
			wg.Add(1)
			go func() {
				defer wg.Done()
				if c.sigCtx != nil {
					select {
					case sem <- struct{}{}:
					case <-c.sigCtx.Done():
						wrcs[i] = 143
						return
					}
				} else {
					sem <- struct{}{}
				}
				defer func() { <-sem }()
				var ob, eb bytes.Buffer
				wa := mvWorkerApp(a, c.effParallel, &ob, &eb)
				wrcs[i] = multiRunAsk(wa, AskOpts{
					Ctx:        c.sigCtx,
					Topic:      br.name,
					Agent:      agentArg,
					Scope:      c.scope,
					CWD:        br.cwd,
					Model:      c.model,
					Readonly:   c.readonly,
					Offline:    c.offline,
					Msg:        prompts[i],
					TimeoutSec: c.optTimeout,
					Out:        &ob,
					Err:        &eb,
				})
			}()
			if i < c.k-1 {
				mvSleepStagger(stagger)
			}
		}
		wg.Wait()
		if c.sigCtx != nil && c.sigCtx.Err() != nil {
			break
		}

		okCnt, failCnt := 0, 0
		for i := 0; i < c.k; i++ {
			if wrcs[i] == 0 {
				okCnt++
			} else {
				failCnt++
			}
		}
		dt := int(time.Since(t0).Seconds())
		postHead := 0
		if st, err := board.GetStats(c.pdir, 0); err == nil {
			postHead = st.Head
		}
		a.errf("[peer] discuss 第 %d/%d 轮完成：成功=%d/%d（失败=%d），耗时=%ds，看板 head=#%d", round, c.optRounds, okCnt, c.k, failCnt, dt, postHead)
		waveLines = append(waveLines, fmt.Sprintf("- Round %d/%d: 成功=%d/%d（失败=%d）, 耗时=%ds, 看板 head=#%d\n", round, c.optRounds, okCnt, c.k, failCnt, dt, postHead))
		round++
	}

	run := mvDiscussRun{
		waveLog:        strings.Join(waveLines, ""),
		convergedRound: convergedRound,
	}
	if c.verifyCmd != "" && convergedRound == 0 {
		vout, vrc := mvRunShellCommand(c.cwd, c.verifyCmd, true)
		run.finalVerifyOut = vout
		rcCopy := vrc
		run.finalVerifyRC = &rcCopy
		if vrc == 0 {
			mvBoardAppend(a, c.from, "discuss-verify", c.from, "verify", "FINAL PASS："+vout)
		} else {
			mvBoardAppend(a, c.from, "discuss-verify", c.from, "verify", fmt.Sprintf("FINAL FAIL (rc=%d)：%s", vrc, vout))
		}
	}
	return run
}

func (c *mvDiscussCtx) runAsync() mvDiscussRun {
	a := c.a
	// Seed one open task per role when the shared pool has no open work yet.
	if _, tasks, err := board.TaskList(c.pdir, "open", nil, ""); err == nil && len(tasks) == 0 {
		for _, br := range c.branches {
			_, _ = board.TaskAdd(c.pdir, br.tag, br.role, nil, "", "", store.PeerFrom(), c.from, false)
		}
	}
	initialHead := 0
	if st, err := board.GetStats(c.pdir, 0); err == nil {
		initialHead = st.Head
	}
	sigCtx := c.sigCtx
	if sigCtx == nil {
		sigCtx = context.Background()
	}
	start := time.Now()
	deadline := c.asyncDeadline
	if deadline.IsZero() {
		totalRounds := c.optRounds
		if totalRounds < 1 {
			totalRounds = 1
		}
		deadline = start.Add(time.Duration(c.optTimeout) * time.Duration(totalRounds) * time.Second)
	}
	minRemain := c.minAsyncRemain
	if minRemain <= 0 {
		minRemain = 15 * time.Second
		if half := time.Duration(c.optTimeout/2) * time.Second; half > 0 && half < minRemain {
			minRemain = half
		}
	}
	var mu sync.Mutex
	var claimMu sync.Mutex
	activeWorkers := 0
	var waveLines []string
	sem := make(chan struct{}, c.effParallel)
	var wg sync.WaitGroup
	stagger := mvStaggerSeconds("PEER_DISCUSS_STAGGER", 0.08)
	for i := range c.branches {
		if sigCtx.Err() != nil {
			break
		}
		i := i
		br := c.branches[i]
		wg.Add(1)
		go func() {
			defer wg.Done()
			lastHead := initialHead
			var wa *App
			iter := 0
			for iter < c.optRounds {
				if sigCtx.Err() != nil || time.Until(deadline) < minRemain {
					break
				}
				select {
				case sem <- struct{}{}:
				case <-sigCtx.Done():
					return
				}
				if sigCtx.Err() != nil || time.Until(deadline) < minRemain {
					<-sem
					break
				}
				// Serialize claim + activeWorkers bookkeeping so idle workers never exit
				// prematurely while active peers may still `task split` new subtasks.
				claimMu.Lock()
				task, claimErr := board.TaskClaim(c.pdir, br.name, c.from, nil)
				if claimErr == nil {
					activeWorkers++
					claimMu.Unlock()
				} else {
					busy := activeWorkers
					claimMu.Unlock()
					<-sem
					if errors.Is(claimErr, board.ErrConflict) && busy > 0 && time.Until(deadline) >= minRemain {
						select {
						case <-sigCtx.Done():
							return
						case <-time.After(50 * time.Millisecond):
						}
						continue
					}
					break
				}
				curHead := lastHead
				if st, err := board.GetStats(c.pdir, 0); err == nil {
					curHead = st.Head
				}
				delta := mvBoardReadText(c.pdir, board.ReadOpts{Since: lastHead, Compact: true, MaxChars: 12000})
				prevHead := lastHead
				lastHead = curHead
				taskSnap := mvTaskListText(c.pdir)
				remaining := c.optTimeout
				if rem := int(time.Until(deadline).Seconds()); rem < remaining {
					remaining = rem
				}
				if remaining < 1 {
					remaining = 1
				}
				prompt := mvDiscussAsyncPromptText(iter+1, c.optRounds, c.from, br.name, br.tag, br.role, c.preamble, c.k, task, prevHead, curHead, delta, taskSnap, br.wtNote, remaining, c.verifyCmd)
				agentArg := ""
				if !mvFileExists(filepath.Join(br.dir, "meta")) {
					agentArg = br.agent
				}
				if wa == nil {
					wa = mvWorkerApp(a, c.effParallel, io.Discard, io.Discard)
				}
				tAsk := time.Now()
				var askOb, askEb bytes.Buffer
				wa.Stdout = &askOb
				wa.Stderr = &askEb
				rc := multiRunAsk(wa, AskOpts{
					Ctx:        sigCtx,
					Topic:      br.name,
					Agent:      agentArg,
					Scope:      c.scope,
					CWD:        br.cwd,
					Model:      c.model,
					Readonly:   c.readonly,
					Offline:    c.offline,
					Msg:        prompt,
					TimeoutSec: remaining,
					Out:        &askOb,
					Err:        &askEb,
				})
				iter++
				// Auto-record progress when the branch did not mark the task itself.
				if cur, _, _, err := board.TaskShow(c.pdir, task.ID); err == nil && cur.Status == "claimed" {
					outText := strings.TrimSpace(askOb.String())
					if outText == "" {
						outText = strings.TrimSpace(askEb.String())
					}
					if len([]rune(outText)) > 1000 {
						outText = string([]rune(outText)[:1000]) + "…"
					}
					if rc == 0 {
						if outText == "" {
							outText = "（本轮无输出）"
						}
						if _, uerr := board.TaskUpdate(c.pdir, task.ID, "proved", br.name, outText, c.from, c.cwd); uerr != nil {
							_, _ = board.TaskUpdate(c.pdir, task.ID, "open", "", "自动记录：本轮未能完成（"+uerr.Error()+"）", c.from, c.cwd)
						}
					} else {
						if outText == "" {
							outText = fmt.Sprintf("调用失败 rc=%d", rc)
						} else {
							outText = fmt.Sprintf("调用失败 rc=%d：%s", rc, outText)
						}
						_, _ = board.TaskUpdate(c.pdir, task.ID, "open", "", outText, c.from, c.cwd)
					}
				}
				elapsed := int(time.Since(tAsk).Seconds())
				mu.Lock()
				waveLines = append(waveLines, fmt.Sprintf("- Async %s 第 %d/%d 轮 T#%d: rc=%d, 耗时=%ds\n", br.name, iter, c.optRounds, task.ID, rc, elapsed))
				mu.Unlock()
				claimMu.Lock()
				activeWorkers--
				claimMu.Unlock()
				<-sem
			}
		}()
		if i < len(c.branches)-1 {
			mvSleepStagger(stagger)
		}
	}
	wg.Wait()

	run := mvDiscussRun{waveLog: strings.Join(waveLines, "")}
	converged := false
	if st, err := board.GetStats(c.pdir, 0); err == nil {
		converged = st.Converged
	}
	if converged {
		if c.verifyCmd != "" {
			vout, vrc := mvRunShellCommand(c.cwd, c.verifyCmd, true)
			if vrc == 0 {
				mvBoardAppend(a, c.from, "discuss-verify", c.from, "verify", "PASS（异步任务池收敛验证通过）："+vout)
				run.convergedLabel = "异步任务池"
			} else {
				mvBoardAppend(a, c.from, "discuss-verify", c.from, "verify", fmt.Sprintf("FAIL（异步收敛未通过验证 rc=%d）：%s", vrc, vout))
				run.finalVerifyOut = vout
				rcCopy := vrc
				run.finalVerifyRC = &rcCopy
			}
		} else {
			run.convergedLabel = "异步任务池"
		}
	} else if c.verifyCmd != "" {
		vout, vrc := mvRunShellCommand(c.cwd, c.verifyCmd, true)
		run.finalVerifyOut = vout
		rcCopy := vrc
		run.finalVerifyRC = &rcCopy
		if vrc == 0 {
			mvBoardAppend(a, c.from, "discuss-verify", c.from, "verify", "FINAL PASS："+vout)
		} else {
			mvBoardAppend(a, c.from, "discuss-verify", c.from, "verify", fmt.Sprintf("FINAL FAIL (rc=%d)：%s", vrc, vout))
		}
	}
	return run
}

func (c *mvDiscussCtx) finish(run mvDiscussRun) int {
	a := c.a
	finalStats := "{}"
	if st, err := board.GetStats(c.pdir, 0); err == nil {
		finalStats = mvStatsJSON(st)
	}
	base := filepath.Join(c.pdir, "discuss-"+mvTimestampCompact())
	reportFile := base + ".md"
	repI := 1
	for mvFileExists(reportFile) {
		repI++
		reportFile = fmt.Sprintf("%s-%d.md", base, repI)
	}
	var sb strings.Builder
	fmt.Fprintf(&sb, "# Discuss 汇总：主话题=%s（%d 路 × 最多 %d 轮）\n", c.from, c.k, c.optRounds)
	fmt.Fprintf(&sb, "汇总文件：%s\n", reportFile)
	fmt.Fprintf(&sb, "共享黑板：%s/board.db\n", c.pdir)
	fmt.Fprintf(&sb, "统计信息：%s\n", finalStats)
	if run.convergedRound > 0 {
		fmt.Fprintf(&sb, "提前收敛：第 %d 轮\n", run.convergedRound)
	} else if run.convergedLabel != "" {
		fmt.Fprintf(&sb, "提前收敛：%s\n", run.convergedLabel)
	}
	sb.WriteString("\n## 波次遥测\n")
	sb.WriteString(run.waveLog)
	sb.WriteString("\n## 任务池总览\n")
	sb.WriteString(mvTaskListText(c.pdir))
	sb.WriteString("\n## 关键看板帖子（converge / synthesis / decision / verify / finding / lemma / risk / counterexample / critique）\n")
	sb.WriteString(mvBoardReadText(c.pdir, board.ReadOpts{Kind: "converge,synthesis,decision,verify,finding,lemma,risk,counterexample,critique"}))
	sb.WriteString("\n## 全量看板紧凑索引\n")
	sb.WriteString(mvBoardReadText(c.pdir, board.ReadOpts{Compact: true}))
	if run.finalVerifyRC != nil {
		fmt.Fprintf(&sb, "\n## 最终验证命令（rc=%d）\n", *run.finalVerifyRC)
		sb.WriteString(run.finalVerifyOut)
		sb.WriteString("\n")
	}
	reportContent := sb.String()
	mvWriteFile(reportFile, reportContent)
	_ = store.StateWrite(c.pdir, "waiting", 0, c.preamble, fmt.Sprintf("discuss 完成：%d 路，报告 %s", c.k, reportFile))
	a.errf("[peer] discuss 完成：主话题=%s 汇总=%s 看板=%s/board.db", c.from, reportFile, c.pdir)
	_, _ = io.WriteString(a.Stdout, mvHeadN(reportContent, 80))
	return 0
}

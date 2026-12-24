package cmd

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/exposir/agent-peer/internal/adapter"
	"github.com/exposir/agent-peer/internal/board"
	"github.com/exposir/agent-peer/internal/proc"
	"github.com/exposir/agent-peer/internal/store"
)

var (
	coreNameRe       = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
	coreUsesRe       = regexp.MustCompile(`^[a-z0-9_-]+(,[a-z0-9_-]+)*$`)
	corePeerSlugRe   = regexp.MustCompile(`[^a-z0-9.]`)
	coreJsonSlugRe   = regexp.MustCompile(`[^a-z0-9.]+`)
	coreCodexModelRe = regexp.MustCompile(`^\s*model\s*=\s*"([^"]*)"`)
	coreDstModelRe   = regexp.MustCompile(`(?s)id:\s*agent-default-model.*?\n\s+model:\s*([^\s#]+)`)
)

// ---------- 基础校验/路径辅助（与 peer.sh 文案逐字一致） ----------

func coreCheckTopic(t string) error {
	if t == "" || t == "." || t == ".." || !coreNameRe.MatchString(t) {
		return fmt.Errorf("话题名只能用字母、数字、点、下划线、连字符（不能是 . 或 ..）：%s", t)
	}
	return nil
}

func coreCheckScope(s string) error {
	if s == "" || s == "." || s == ".." || !coreNameRe.MatchString(s) {
		return fmt.Errorf("作用域只能用字母、数字、点、下划线、连字符（不能是 . 或 ..）：%s", s)
	}
	return nil
}

func coreCheckUses(u string) error {
	if u == "" {
		return nil
	}
	if !coreUsesRe.MatchString(u) {
		return fmt.Errorf("--uses 只能是逗号分隔的小写资源名（如 phone,deploy）：%s", u)
	}
	return nil
}

func coreNormalizeAgent(raw string) (string, error) {
	switch raw {
	case "claude", "claude-code", "claudecode":
		return "claude", nil
	case "codex", "codex-cli":
		return "codex", nil
	case "pi":
		return "pi", nil
	case "opencode", "oc":
		return "opencode", nil
	case "qoder", "qodercli":
		return "qoder", nil
	case "dst", "dsh", "dsh-tui":
		return "dst", nil
	default:
		return "", fmt.Errorf("不支持的 agent：%s（可选 claude / codex / qoder / opencode / pi / dst）", raw)
	}
}

func coreKnownAgent(raw string) (string, bool) {
	ag, err := coreNormalizeAgent(raw)
	return ag, err == nil
}

// coreDefaultScope 对齐 peer.sh default_scope：PEER_SCOPE 设了（含空）就不识别宿主，空回落 default。
func coreDefaultScope() string {
	if v, ok := os.LookupEnv("PEER_SCOPE"); ok {
		if v == "" {
			return "default"
		}
		return v
	}
	hi := store.DetectHost()
	if hi.SID == "" {
		return "default"
	}
	if hi.Host == "claude" {
		return hi.SID
	}
	return hi.Host + "-" + hi.SID
}

func corePwd() string {
	if wd, err := os.Getwd(); err == nil && wd != "" {
		return wd
	}
	if p := os.Getenv("PWD"); p != "" {
		return p
	}
	return "."
}

func coreFileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.Mode().IsRegular()
}

func coreDirExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.IsDir()
}

func coreReadTrimNL(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimRight(string(b), "\n")
}

func coreMtimeCompact(path string) string {
	st, err := os.Stat(path)
	if err != nil {
		return ""
	}
	return st.ModTime().Format("2006-01-02 15:04")
}

func coreSplitLines(s string) []string {
	if s == "" {
		return nil
	}
	parts := strings.Split(s, "\n")
	if strings.HasSuffix(s, "\n") {
		parts = parts[:len(parts)-1]
	}
	return parts
}

func coreCutRunes(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}

func corePrintDiagTail(w io.Writer, path string) {
	b, err := os.ReadFile(path)
	if err != nil {
		return
	}
	lines := coreSplitLines(string(b))
	if len(lines) > 5 {
		lines = lines[len(lines)-5:]
	}
	for _, ln := range lines {
		fmt.Fprintln(w, coreCutRunes(ln, 500))
	}
}

// ---------- 模型名 slug（新话题命名） ----------

func corePeerModelSetting(cfg *store.Config, agent, roundModel string) string {
	if roundModel != "" {
		return roundModel
	}
	envKey := "PEER_" + strings.ToUpper(agent) + "_MODEL"
	if v := os.Getenv(envKey); v != "" {
		return v
	}
	if cfg != nil {
		return cfg.ConfigGet(agent + "_model")
	}
	return ""
}

func corePeerSlugChars(m string) string {
	s := strings.ToLower(m)
	s = corePeerSlugRe.ReplaceAllString(s, "-")
	return strings.Trim(s, "-.")
}

func corePeerModelSlug(agent, m string) string {
	switch agent {
	case "codex", "qoder":
	case "dst":
		if i := strings.Index(m, ":"); i >= 0 {
			m = m[i+1:]
		}
	default:
		if i := strings.Index(m, "/"); i >= 0 {
			m = m[i+1:]
		}
	}
	return corePeerSlugChars(m)
}

func coreJSONSlug(m string) string {
	if i := strings.Index(m, "/"); i >= 0 {
		m = m[i+1:]
	}
	s := strings.ToLower(m)
	s = coreJsonSlugRe.ReplaceAllString(s, "-")
	return strings.Trim(s, "-.")
}

func coreJSONModelSlug(path, key string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	var root map[string]any
	if json.Unmarshal(b, &root) != nil {
		return ""
	}
	m, ok := root["model"]
	if !ok {
		return ""
	}
	if key != "" {
		if mm, ok := m.(map[string]any); ok {
			m = mm[key]
		}
	}
	s, ok := m.(string)
	if !ok {
		return ""
	}
	return coreJSONSlug(s)
}

func corePIModelSlug(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	var root map[string]any
	if json.Unmarshal(b, &root) != nil {
		return ""
	}
	s, _ := root["defaultModel"].(string)
	if s == "" {
		return ""
	}
	return coreJSONSlug(s)
}

func coreCodexConfigSlug(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	for _, ln := range strings.Split(string(b), "\n") {
		if m := coreCodexModelRe.FindStringSubmatch(ln); m != nil {
			return corePeerSlugChars(m[1])
		}
	}
	return ""
}

func coreDstConfigSlug(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	m := coreDstModelRe.FindStringSubmatch(string(b))
	if m == nil {
		return ""
	}
	val := strings.Trim(m[1], "'\"")
	val = strings.ToLower(val)
	val = coreJsonSlugRe.ReplaceAllString(val, "-")
	return strings.Trim(val, "-.")
}

func coreModelSlug(cfg *store.Config, agent, roundModel string) string {
	if m := corePeerModelSetting(cfg, agent, roundModel); m != "" {
		return corePeerModelSlug(agent, m)
	}
	home, _ := os.UserHomeDir()
	switch agent {
	case "qoder":
		return coreJSONModelSlug(filepath.Join(home, ".qoder", "settings.json"), "name")
	case "opencode":
		xdg := os.Getenv("XDG_CONFIG_HOME")
		if xdg == "" {
			xdg = filepath.Join(home, ".config")
		}
		return coreJSONModelSlug(filepath.Join(xdg, "opencode", "opencode.json"), "")
	case "pi":
		f := filepath.Join(home, ".pi", "agent", "settings.json")
		if !coreFileExists(f) {
			return ""
		}
		return corePIModelSlug(f)
	case "codex":
		dir := os.Getenv("CODEX_HOME")
		if dir == "" {
			dir = filepath.Join(home, ".codex")
		}
		f := filepath.Join(dir, "config.toml")
		if !coreFileExists(f) {
			return ""
		}
		return coreCodexConfigSlug(f)
	case "dst":
		dir := os.Getenv("DSH_HOME")
		if dir == "" {
			dir = filepath.Join(home, ".dsh")
		}
		prof := os.Getenv("PEER_DST_PROFILE")
		if prof == "" {
			prof = "headless"
		}
		f := filepath.Join(dir, "profiles", prof, "cordis.patch.yml")
		if !coreFileExists(f) {
			return ""
		}
		return coreDstConfigSlug(f)
	}
	return ""
}

func (a *App) coreNewTopicName(agent, roundModel string) string {
	base := agent
	if slug := coreModelSlug(a.Cfg, agent, roundModel); slug != "" {
		base += "-" + slug
	}
	base += "-" + time.Now().Format("20060102-150405")
	t := base
	for i := 2; ; i++ {
		if _, err := os.Stat(a.topicDir(t)); err != nil {
			return t
		}
		t = fmt.Sprintf("%s-%d", base, i)
	}
}

// ---------- 独占资源锁 ----------

func writeLockPhase(lockDir, phase, rawFile string) {
	if lockDir == "" {
		return
	}
	var sb strings.Builder
	sb.WriteString("phase=")
	sb.WriteString(phase)
	sb.WriteByte('\n')
	if rawFile != "" {
		sb.WriteString("raw_file=")
		sb.WriteString(rawFile)
		sb.WriteByte('\n')
	}
	sb.WriteString("updated=")
	sb.WriteString(strconv.FormatInt(time.Now().Unix(), 10))
	sb.WriteByte('\n')
	_ = store.AtomicWriteFile(filepath.Join(lockDir, "phase"), []byte(sb.String()), 0o644)
}

func coreWaitResource(ctx context.Context, lockDir, desc string, waitSec, stepSec int, stderr io.Writer) int {
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return 143
	}
	if store.TryMutex(lockDir, stderr) {
		return 0
	}
	pid := store.ReadTrim(filepath.Join(lockDir, "pid"))
	fmt.Fprintf(stderr, "[peer] %s 被占用（进程 %s），排队等待，最多 %d 秒\n", desc, pid, waitSec)
	waited := 0
	for {
		if waited >= waitSec {
			fmt.Fprintf(stderr, "peer: 排队超过 %d 秒，%s 仍被占用\n", waitSec, desc)
			return 3
		}
		select {
		case <-ctx.Done():
			return 143
		case <-time.After(time.Duration(stepSec) * time.Second):
		}
		waited += stepSec
		if store.TryMutex(lockDir, stderr) {
			fmt.Fprintf(stderr, "[peer] %s 排队结束（约 %d 秒）\n", desc, waited)
			return 0
		}
	}
}

func coreAcquireResources(ctx context.Context, lm *store.LockManager, cfg *store.Config, uses, topic string, stderr io.Writer) int {
	if uses == "" {
		return 0
	}
	seen := map[string]bool{}
	var names []string
	for _, r := range strings.Split(uses, ",") {
		r = strings.TrimSpace(r)
		if r == "" || seen[r] {
			continue
		}
		seen[r] = true
		names = append(names, r)
	}
	sort.Strings(names)
	step := 5
	if v := strings.TrimSpace(os.Getenv("PEER_WAIT_STEP")); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			step = n
		}
	}
	for _, r := range names {
		lockDir := filepath.Join(cfg.PeerHome, "res", r)
		if rc := coreWaitResource(ctx, lockDir, "独占资源 "+r, cfg.WaitSec, step, stderr); rc != 0 {
			return rc
		}
		lm.Hold(lockDir)
		_ = os.WriteFile(filepath.Join(lockDir, "topic"), []byte(topic+"\n"), 0o644)
	}
	return 0
}

// ---------- ask ----------

func (a *App) runAsk(opts AskOpts) int {
	out := opts.Out
	if out == nil {
		out = a.Stdout
	}
	if out == nil {
		out = io.Discard
	}
	errW := opts.Err
	if errW == nil {
		errW = a.Stderr
	}
	if errW == nil {
		errW = io.Discard
	}
	errf := func(format string, args ...any) {
		fmt.Fprintf(errW, format+"\n", args...)
	}

	topic := opts.Topic
	if topic == "" {
		errf("peer: ask 需要话题名")
		return 1
	}
	if err := coreCheckTopic(topic); err != nil {
		errf("peer: %v", err)
		return 1
	}
	scope := opts.Scope
	if scope != "" {
		if err := coreCheckScope(scope); err != nil {
			errf("peer: %v", err)
			return 1
		}
	}
	agent := ""
	if opts.Agent != "" {
		ag, err := coreNormalizeAgent(opts.Agent)
		if err != nil {
			errf("peer: %v", err)
			return 1
		}
		agent = ag
	}
	if err := coreCheckUses(opts.Uses); err != nil {
		errf("peer: %v", err)
		return 1
	}
	msg := opts.Msg
	if strings.TrimSpace(msg) == "" {
		errf("peer: 消息为空（从 stdin 传入，例如 heredoc）")
		return 1
	}
	msg = strings.TrimRight(msg, "\n")

	lm := a.LM
	owned := false
	if !opts.KeepLocks || lm == nil {
		lm = store.NewLockManager()
		owned = true
	}
	if owned {
		defer lm.ReleaseAll()
	}

	if opts.Ctx == nil {
		opts.Ctx = a.ctx()
	}
	if rc := a.Cfg.Admit(lm, topic, scope, opts.Wait, errW); rc != 0 {
		if rc == 143 {
			return 143
		}
		return 3
	}

	dir := a.topicDir(topic)
	cwd := opts.CWD
	session := ""
	if coreFileExists(filepath.Join(dir, "meta")) {
		bound := store.MetaGet(dir, "agent")
		if agent != "" && agent != bound {
			errf("peer: 话题 %s 已绑定 %s，不能改用 %s；换个话题名", topic, bound, agent)
			return 1
		}
		ag, err := coreNormalizeAgent(bound)
		if err != nil {
			errf("peer: %v", err)
			return 1
		}
		agent = ag
		session = store.MetaGet(dir, "session")
		if session == "anchor" {
			errf("peer: 话题 %s 是聚合锚点（无单一会话），请用 say 新开主线话题或用 merge --digest 归档", topic)
			return 1
		}
		if cwd == "" {
			cwd = store.MetaGet(dir, "cwd")
		}
	} else {
		if agent == "" {
			errf("peer: 新话题需要 --agent")
			return 1
		}
	}
	if cwd == "" {
		cwd = corePwd()
	}
	if err := store.CheckCWD(cwd); err != nil {
		errf("peer: %v", err)
		return 1
	}
	if err := adapter.CheckCLI(agent); err != nil {
		errf("peer: %v", err)
		return 1
	}

	if err := os.MkdirAll(filepath.Join(dir, "raw"), 0o755); err != nil {
		errf("peer: %v", err)
		return 1
	}
	lockDir := filepath.Join(dir, "lock")
	timeoutSec := a.Cfg.TimeoutSec
	if opts.TimeoutSec > 0 {
		timeoutSec = opts.TimeoutSec
	}
	info := fmt.Sprintf("agent=%s\ncwd=%s\ntimeout=%d\nuses=%s\noutput_mode=%s\n", agent, cwd, timeoutSec, opts.Uses, adapter.OutputMode(agent))
	_ = os.WriteFile(filepath.Join(lockDir, "info"), []byte(info), 0o644)

	turn := store.Turns(dir) + 1
	goalHint := opts.GoalHint
	if goalHint == "" && turn == 1 {
		goalHint = msg
	}
	if opts.Uses != "" {
		writeLockPhase(lockDir, "queue_resources", "")
		_ = store.StateWrite(dir, "running", 0, goalHint, "")
		if rc := coreAcquireResources(opts.Ctx, lm, a.Cfg, opts.Uses, topic, errW); rc != 0 {
			if !coreFileExists(filepath.Join(dir, "meta")) {
				_ = os.Remove(filepath.Join(dir, "state.json"))
				_ = os.Remove(filepath.Join(dir, "raw"))
			} else if rc == 143 {
				_ = store.StateWrite(dir, "interrupted", 143, goalHint, "排队等待资源时被中断")
			}
			return rc
		}
	}

	turn = store.Turns(dir) + 1
	raw := filepath.Join(dir, "raw", fmt.Sprintf("%03d-%s.log", turn, agent))
	writeLockPhase(lockDir, "running", filepath.Base(raw))
	_ = os.Remove(filepath.Join(dir, "closed"))
	_ = store.AppendTranscript(dir, store.PeerFrom()+" → "+agent, msg)
	_ = store.StateWrite(dir, "running", 0, goalHint, "")

	readonly := opts.Readonly || os.Getenv("PEER_READONLY") != ""
	offline := opts.Offline || os.Getenv("PEER_OFFLINE") != ""
	cfg := a.Cfg
	if opts.TimeoutSec > 0 {
		cp := *a.Cfg
		cp.TimeoutSec = opts.TimeoutSec
		cfg = &cp
	}
	rootTopic := a.Cfg.RootTopicOf(topic)

	res, runErr := adapter.Run(adapter.RunOpts{
		Ctx:       opts.Ctx,
		Cfg:       cfg,
		Agent:     agent,
		Session:   session,
		CWD:       cwd,
		Prompt:    msg,
		RawLog:    raw,
		LockDir:   lockDir,
		Topic:     topic,
		RootTopic: rootTopic,
		Readonly:  readonly,
		Offline:   offline,
		Model:     opts.Model,
		Stderr:    errW,
	})
	writeLockPhase(lockDir, "finalizing", filepath.Base(raw))
	if runErr != nil && res.ExitCode == 0 {
		res.ExitCode = 1
	}
	if res.Usage != nil && res.Usage.HasMetrics() {
		res.Usage.Turn = turn
		res.Usage.Agent = agent
		_, _ = store.AppendUsage(dir, *res.Usage)
	}
	ansPath := res.AnswerFile
	if ansPath == "" {
		ansPath = raw + ".answer"
	}
	ansNonEmpty := false
	if st, err := os.Stat(ansPath); err == nil && st.Size() > 0 {
		ansNonEmpty = true
	}

	// 额度判断放在会话号检查之前：首轮拿不到会话号也按额度退出 4
	if q := proc.QuotaLine(raw, msg); q != "" && (res.ExitCode != 0 || !ansNonEmpty) {
		if res.Session != "" {
			_ = store.MetaWrite(dir, agent, res.Session, cwd)
		}
		_ = store.AppendTranscript(dir, agent+"（未回答：额度/限流）", q)
		_ = store.StateWrite(dir, "needs_you", 4, goalHint, "额度/限流："+q)
		errf("peer: %s 额度或限流：%s", agent, q)
		if res.Session != "" {
			errf("peer: 话题 %s 会话 %s 已保留，恢复后用同一话题重发", topic, res.Session)
		} else {
			errf("peer: 话题 %s 首轮没建成会话，恢复后用同一话题重发（仍需 --agent）", topic)
		}
		return 4
	}
	// 超时放在会话号检查之前：首轮超时可能拿不到会话号，也要按超时提示
	if res.TimedOut || res.ExitCode == 124 || res.ExitCode == 142 {
		if res.Session != "" {
			_ = store.MetaWrite(dir, agent, res.Session, cwd)
		}
		_ = store.AppendTranscript(dir, agent+"（超时中断）",
			fmt.Sprintf("超过 %d 秒被中断，它起的子进程已清理；可能已改了部分文件。原始输出：%s", timeoutSec, raw))
		_ = store.StateWrite(dir, "needs_you", 5, goalHint, fmt.Sprintf("超过 %d 秒超时中断", timeoutSec))
		errf("peer: %s 超过 %d 秒被中断（子进程已清理），可能已改了部分文件。", agent, timeoutSec)
		errf("peer: 不要从头重发任务：先看工作目录现状，再用同一话题 say 让它检查已做的部分并继续；任务本身太大就拆小或调大 PEER_TIMEOUT")
		return 5
	}
	if res.ExitCode == 143 {
		_ = store.StateWrite(dir, "interrupted", 143, goalHint, "被信号中断")
		return 143
	}
	if res.Session == "" {
		_ = store.StateWrite(dir, "needs_you", 2, goalHint, "未拿到 "+agent+" 会话号")
		errf("peer: 未拿到 %s 会话号，原始输出：%s", agent, raw)
		return 2
	}
	_ = store.MetaWrite(dir, agent, res.Session, cwd)
	if res.ExitCode != 0 || !ansNonEmpty {
		gotAns := ""
		if ansNonEmpty {
			gotAns = "；已拿到的回答：" + ansPath
		}
		_ = store.AppendTranscript(dir, fmt.Sprintf("%s（调用失败 rc=%d）", agent, res.ExitCode),
			fmt.Sprintf("原始输出：%s%s", raw, gotAns))
		_ = store.StateWrite(dir, "needs_you", res.ExitCode, goalHint, fmt.Sprintf("调用失败 rc=%d", res.ExitCode))
		errf("peer: %s 调用失败（rc=%d），原始输出：%s%s", agent, res.ExitCode, raw, gotAns)
		corePrintDiagTail(errW, proc.DiagFile(raw))
		return 2
	}

	answer := res.Answer
	if answer == "" && ansNonEmpty {
		if b, err := os.ReadFile(ansPath); err == nil {
			answer = string(b)
		}
	}
	answer = strings.TrimRight(answer, "\n")
	_ = store.AppendTranscript(dir, agent, answer)
	_ = store.StateWrite(dir, "waiting", 0, goalHint, answer)
	if coreFileExists(filepath.Join(dir, "parent")) ||
		coreFileExists(filepath.Join(a.topicDir(rootTopic), "board.db")) ||
		coreFileExists(filepath.Join(a.topicDir(rootTopic), "board.jsonl")) {
		_, _ = board.AppendPost(a.topicDir(rootTopic), fmt.Sprintf("%s(%s)", topic, agent), topic, "done", answer, nil, nil)
	}
	errf("[peer] 话题=%s agent=%s 会话=%s 轮次=%d 记录=%s/transcript.md", topic, agent, res.Session, turn, dir)
	fmt.Fprintf(out, "%s\n", answer)
	return 0
}

func (a *App) cmdAsk(args []string) int {
	topic := ""
	if len(args) > 0 {
		topic = args[0]
	}
	if topic == "" {
		a.errf("peer: ask 需要话题名")
		return 1
	}
	if err := coreCheckTopic(topic); err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	args = args[1:]

	agent, cwd, scope, uses, model := "", "", "", "", ""
	wait, readonly, offline := false, false, false
	for len(args) > 0 {
		arg := args[0]
		switch arg {
		case "--scope":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			scope = args[1]
			if err := coreCheckScope(scope); err != nil {
				a.errf("peer: %v", err)
				return 1
			}
			args = args[2:]
		case "--agent":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			ag, err := coreNormalizeAgent(args[1])
			if err != nil {
				a.errf("peer: %v", err)
				return 1
			}
			agent = ag
			args = args[2:]
		case "--cwd":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			cwd = args[1]
			args = args[2:]
		case "--wait":
			wait = true
			args = args[1:]
		case "--readonly":
			readonly = true
			args = args[1:]
		case "--offline":
			offline = true
			args = args[1:]
		case "--uses":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			uses = args[1]
			args = args[2:]
		case "--model":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			model = args[1]
			args = args[2:]
		default:
			a.errf("peer: 未知参数：%s", arg)
			return 1
		}
	}
	if err := coreCheckUses(uses); err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	msg := strings.TrimRight(a.readAllStdin(), "\n")
	if strings.TrimSpace(msg) == "" {
		a.errf("peer: 消息为空（从 stdin 传入，例如 heredoc）")
		return 1
	}
	return a.runAsk(AskOpts{
		Topic:    topic,
		Agent:    agent,
		Scope:    scope,
		CWD:      cwd,
		Wait:     wait,
		Uses:     uses,
		Model:    model,
		Readonly: effectiveReadonly(readonly),
		Offline:  effectiveOffline(offline),
		Msg:      msg,
	})
}

// ---------- say / new ----------

func (a *App) cmdSayOrNew(mode string, args []string) int {
	agent := ""
	if len(args) > 0 && args[0] != "" && !strings.HasPrefix(args[0], "--") {
		ag, err := coreNormalizeAgent(args[0])
		if err != nil {
			a.errf("peer: %v", err)
			return 1
		}
		agent = ag
		args = args[1:]
	}
	scope := coreDefaultScope()
	cwd, uses, model := "", "", ""
	wait, readonly, offline := false, false, false
	for len(args) > 0 {
		arg := args[0]
		switch arg {
		case "--scope":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			scope = args[1]
			args = args[2:]
		case "--cwd":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			cwd = args[1]
			args = args[2:]
		case "--wait":
			wait = true
			args = args[1:]
		case "--readonly":
			readonly = true
			args = args[1:]
		case "--offline":
			offline = true
			args = args[1:]
		case "--uses":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			uses = args[1]
			args = args[2:]
		case "--model":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			model = args[1]
			args = args[2:]
		default:
			if agent == "" {
				if ag, ok := coreKnownAgent(arg); ok {
					agent = ag
					args = args[1:]
					continue
				}
			}
			a.errf("peer: 未知参数：%s", arg)
			return 1
		}
	}
	if err := coreCheckScope(scope); err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	if err := coreCheckUses(uses); err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	msg := strings.TrimRight(a.readAllStdin(), "\n")
	if strings.TrimSpace(msg) == "" {
		a.errf("peer: 消息为空（从 stdin 传入，例如 heredoc）")
		return 1
	}
	if cwd != "" {
		if err := store.CheckCWD(cwd); err != nil {
			a.errf("peer: %v", err)
			return 1
		}
	}
	if agent == "" {
		for _, cand := range store.AgentOrder {
			if _, err := exec.LookPath(store.AgentCLI(cand)); err == nil {
				agent = cand
				break
			}
		}
		if agent == "" {
			a.errf("peer: 没有可用的 agent 命令行（%s 都没装）", strings.Join(store.AgentOrder, " "))
			return 1
		}
		a.errf("[peer] 未指定 agent，按优先顺序用 %s", agent)
	}
	if err := adapter.CheckCLI(agent); err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	topic := ""
	if mode == "say" {
		cf := a.Cfg.CurrentFile(scope, agent)
		if coreFileExists(cf) {
			topic = a.readCurrent(scope, agent)
		}
	}
	isNew := false
	if topic == "" {
		topic = a.coreNewTopicName(agent, model)
		isNew = true
	}
	lm := a.LM
	if lm == nil {
		lm = store.NewLockManager()
		a.LM = lm
	}
	if rc := a.Cfg.Admit(lm, topic, scope, wait, a.Stderr); rc != 0 {
		return 3
	}
	defer lm.ReleaseAll()
	_ = a.saveCurrent(scope, agent, topic)
	if isNew {
		a.errf("[peer] 新话题 %s（作用域 %s 下 %s 的当前话题）", topic, scope, agent)
	}
	return a.runAsk(AskOpts{
		Topic:     topic,
		Agent:     agent,
		Scope:     scope,
		CWD:       cwd,
		Wait:      wait,
		Uses:      uses,
		Model:     model,
		Readonly:  readonly,
		Offline:   offline,
		Msg:       msg,
		KeepLocks: true,
	})
}

// ---------- adopt / list / show / current / attach ----------

func (a *App) cmdAdopt(args []string) int {
	topic := ""
	if len(args) > 0 {
		topic = args[0]
	}
	if topic == "" {
		a.errf("peer: adopt 需要话题名")
		return 1
	}
	if err := coreCheckTopic(topic); err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	args = args[1:]
	agent, session, cwd := "", "", ""
	for len(args) > 0 {
		arg := args[0]
		switch arg {
		case "--agent":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			ag, err := coreNormalizeAgent(args[1])
			if err != nil {
				a.errf("peer: %v", err)
				return 1
			}
			agent = ag
			args = args[2:]
		case "--session":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			session = args[1]
			args = args[2:]
		case "--cwd":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			cwd = args[1]
			args = args[2:]
		default:
			a.errf("peer: 未知参数：%s", arg)
			return 1
		}
	}
	if agent == "" || session == "" {
		a.errf("peer: adopt 需要 --agent 和 --session")
		return 1
	}
	dir := a.topicDir(topic)
	if coreFileExists(filepath.Join(dir, "meta")) {
		a.errf("peer: 话题 %s 已存在（%s %s）", topic, store.MetaGet(dir, "agent"), store.MetaGet(dir, "session"))
		return 1
	}
	if cwd == "" {
		cwd = corePwd()
	}
	_ = store.MetaWrite(dir, agent, session, cwd)
	_ = store.AppendTranscript(dir, "登记", fmt.Sprintf("接管已有 %s 会话 %s（之前的对话在该 agent 自己的会话记录里）", agent, session))
	_ = store.StateWrite(dir, "waiting", 0, "", "接管已有 "+agent+" 会话")
	a.outf("已登记：%s → %s %s", topic, agent, session)
	return 0
}

func (a *App) cmdList() int {
	topicsDir := filepath.Join(a.Cfg.PeerHome, "topics")
	if !coreDirExists(topicsDir) {
		a.outf("（暂无话题）")
		return 0
	}
	entries, err := os.ReadDir(topicsDir)
	if err != nil {
		return 0
	}
	lines := make([]string, len(entries))
	workers := 16
	if len(entries) < workers {
		workers = len(entries)
	}
	if workers > 0 {
		idxCh := make(chan int, len(entries))
		for i := range entries {
			idxCh <- i
		}
		close(idxCh)
		var wg sync.WaitGroup
		wg.Add(workers)
		for w := 0; w < workers; w++ {
			go func() {
				defer wg.Done()
				for idx := range idxCh {
					e := entries[idx]
					if !e.IsDir() {
						continue
					}
					d := filepath.Join(topicsDir, e.Name())
					metaPath := filepath.Join(d, "meta")
					if !coreFileExists(metaPath) {
						continue
					}
					meta := store.ParseKV(metaPath)
					lines[idx] = fmt.Sprintf("%-32s %-9s %-40s 轮次=%-3d %s",
						e.Name(), meta["agent"], meta["session"], store.Turns(d),
						coreMtimeCompact(filepath.Join(d, "transcript.md")))
				}
			}()
		}
		wg.Wait()
	}
	for _, ln := range lines {
		if ln != "" {
			a.outf("%s", ln)
		}
	}
	return 0
}

func (a *App) cmdShow(args []string) int {
	topic := ""
	scope := coreDefaultScope()
	n := ""
	if len(args) > 0 && args[0] != "" && !strings.HasPrefix(args[0], "--") {
		topic = args[0]
		args = args[1:]
	}
	for len(args) > 0 {
		arg := args[0]
		switch arg {
		case "--scope":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			scope = args[1]
			args = args[2:]
		case "--tail":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			n = args[1]
			args = args[2:]
		default:
			a.errf("peer: 未知参数：%s", arg)
			return 1
		}
	}
	if err := coreCheckScope(scope); err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	agent := ""
	if topic == "" {
		agent = a.readLastAgent(scope)
		if agent == "" {
			a.errf("peer: 作用域 %s 还没用过 agent，show 需要话题名", scope)
			return 1
		}
	} else if !coreDirExists(a.topicDir(topic)) {
		if ag, ok := coreKnownAgent(topic); ok {
			agent = ag
		}
	}
	if agent != "" {
		topic = a.readCurrent(scope, agent)
		if topic == "" {
			a.errf("peer: 作用域 %s 里 %s 没有当前话题", scope, agent)
			return 1
		}
	}
	if err := coreCheckTopic(topic); err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	dir := a.topicDir(topic)
	tr := filepath.Join(dir, "transcript.md")
	if !coreFileExists(tr) {
		a.errf("peer: 没有话题：%s", topic)
		return 1
	}
	a.outf("# %s（%s %s，cwd=%s）", topic, store.MetaGet(dir, "agent"),
		store.MetaGet(dir, "session"), store.MetaGet(dir, "cwd"))
	if n != "" {
		return a.coreTailTranscript(tr, n)
	}
	b, err := os.ReadFile(tr)
	if err != nil {
		return 1
	}
	_, _ = a.Stdout.Write(b)
	return 0
}

func (a *App) coreTailTranscript(path, nStr string) int {
	n, err := strconv.Atoi(nStr)
	if err != nil {
		a.errf("tail: %s: invalid number of lines", nStr)
		return 1
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return 1
	}
	s := string(b)
	if s == "" || n == 0 {
		return 0
	}
	lines := coreSplitLines(s)
	if n < 0 {
		skip := -n - 1
		if skip >= len(lines) {
			return 0
		}
		lines = lines[skip:]
	} else if n < len(lines) {
		lines = lines[len(lines)-n:]
	}
	for _, ln := range lines {
		fmt.Fprintln(a.Stdout, ln)
	}
	return 0
}

func (a *App) cmdCurrent(args []string) int {
	scope := coreDefaultScope()
	for len(args) > 0 {
		arg := args[0]
		switch arg {
		case "--scope":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			scope = args[1]
			args = args[2:]
		default:
			a.errf("peer: 未知参数：%s", arg)
			return 1
		}
	}
	if err := coreCheckScope(scope); err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	d := a.currentDir(scope)
	if !coreDirExists(d) {
		a.outf("（作用域 %s 没有当前话题）", scope)
		return 0
	}
	entries, err := os.ReadDir(d)
	if err == nil {
		for _, e := range entries {
			if e.IsDir() || strings.HasPrefix(e.Name(), ".") {
				continue
			}
			a.outf("%-9s %s", e.Name(), coreReadTrimNL(filepath.Join(d, e.Name())))
		}
	}
	last := filepath.Join(d, ".last")
	if coreFileExists(last) {
		a.outf("最近使用：%s", coreReadTrimNL(last))
	}
	return 0
}

func (a *App) cmdAttach(args []string) int {
	topic := ""
	if len(args) > 0 {
		topic = args[0]
	}
	if topic == "" {
		a.errf("peer: attach 需要话题名")
		return 1
	}
	if err := coreCheckTopic(topic); err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	args = args[1:]
	scope := coreDefaultScope()
	for len(args) > 0 {
		arg := args[0]
		switch arg {
		case "--scope":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			scope = args[1]
			args = args[2:]
		default:
			a.errf("peer: 未知参数：%s", arg)
			return 1
		}
	}
	if err := coreCheckScope(scope); err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	d := a.topicDir(topic)
	if !coreFileExists(filepath.Join(d, "meta")) {
		a.errf("peer: 话题不存在：%s（用 peer.sh list 查）", topic)
		return 1
	}
	if store.MetaGet(d, "session") == "anchor" {
		a.errf("peer: 话题 %s 是聚合锚点（无单一会话），不能 attach 为续聊话题", topic)
		return 1
	}
	agent, err := coreNormalizeAgent(store.MetaGet(d, "agent"))
	if err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	_ = a.saveCurrent(scope, agent, topic)
	a.errf("[peer] 已接回话题 %s（作用域 %s 下 %s 的当前话题，会话=%s 轮次=%d）",
		topic, scope, agent, store.MetaGet(d, "session"), store.Turns(d))
	return 0
}

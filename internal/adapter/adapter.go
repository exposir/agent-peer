// [INPUT]: 依赖 internal/proc 子进程监管器/有界尾读、internal/store 状态/用量落盘器与同包各 Agent 适配器
// [OUTPUT]: 提供 CheckCLI、DefaultAgentFor/DefaultAgent、Dispatch 统一调度入口、timeoutGracePolicy 软超时重检策略、forEachLogLine 流式逐行日志迭代及日志/用量提取公共辅助
// [POS]: internal/adapter 的多 Agent 适配中枢，屏蔽底层 CLI 参数、流式输出与用量格式差异，避免多 MB 日志整文件读入内存
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package adapter

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/exposir/agent-peer/internal/proc"
	"github.com/exposir/agent-peer/internal/store"
)

// CheckCLI verifies the agent's underlying CLI is on PATH, matching peer.sh check_cli().
func CheckCLI(agent string) error {
	canonical, err := store.NormalizeAgent(agent)
	if err != nil {
		return err
	}
	cli := store.AgentCLI(canonical)
	if _, err := exec.LookPath(cli); err != nil {
		return fmt.Errorf("%s 的命令行 %s 没装", canonical, cli)
	}
	return nil
}

// DefaultAgentFor picks the first installed CLI following cfg.AgentPriority()
// (PEER_DEFAULT_AGENT > ~/.peer/config default_agent > store.AgentOrder).
func DefaultAgentFor(cfg *store.Config) (string, error) {
	order := store.AgentOrder
	if cfg != nil {
		order = cfg.AgentPriority()
	}
	for _, ag := range order {
		if _, err := exec.LookPath(store.AgentCLI(ag)); err == nil {
			return ag, nil
		}
	}
	return "", fmt.Errorf("没有可用的 agent 命令行（%s 都没装）", strings.Join(order, " "))
}

// DefaultAgent picks the first installed CLI using LoadConfig().AgentPriority().
func DefaultAgent() (string, error) {
	return DefaultAgentFor(store.LoadConfig())
}

// Run dispatches one agent turn, mirroring peer.sh call_<agent>.
// Process failures are reported via RunResult.ExitCode; error is only for
// setup/IO failures that prevented producing a normal adapter result.
func Run(opts RunOpts) (RunResult, error) {
	agent, err := store.NormalizeAgent(opts.Agent)
	if err != nil {
		return RunResult{}, err
	}
	if opts.RawLog == "" {
		return RunResult{}, fmt.Errorf("adapter: RawLog 不能为空")
	}
	env, err := buildEnv(opts)
	if err != nil {
		return RunResult{Session: opts.Session, AnswerFile: opts.RawLog + ".answer"}, err
	}
	model := modelForAgent(opts, agent)
	switch agent {
	case "claude":
		return runClaude(opts, env, model)
	case "codex":
		return runCodex(opts, env, model)
	case "qoder":
		return runQoder(opts, env, model)
	case "pi":
		return runPi(opts, env, model)
	case "opencode":
		return runOpencode(opts, env, model)
	case "dst":
		return runDst(opts, env, model)
	case "agy":
		return runAgy(opts, env, model)
	default:
		return RunResult{}, fmt.Errorf("不支持的 agent：%s", agent)
	}
}

func buildEnv(opts RunOpts) ([]string, error) {
	peerHome, selfBin := "", ""
	if opts.Cfg != nil {
		peerHome = opts.Cfg.PeerHome
		selfBin = opts.Cfg.SelfBin
	}
	if peerHome == "" {
		peerHome = os.Getenv("PEER_HOME")
	}
	if peerHome == "" {
		if h, err := os.UserHomeDir(); err == nil {
			peerHome = filepath.Join(h, ".peer")
		}
	}
	if selfBin == "" {
		selfBin = os.Getenv("PEER_BIN")
	}
	if selfBin == "" {
		if exe, err := os.Executable(); err == nil {
			selfBin = exe
		}
	}
	eopts := proc.EnvOpts{
		Bin:          selfBin,
		RootTopic:    opts.RootTopic,
		Topic:        opts.Topic,
		Tag:          opts.Tag,
		Readonly:     opts.Readonly,
		Offline:      opts.Offline,
		StripSecrets: opts.StripSecrets,
		PeerHome:     peerHome,
	}
	if hbin, herr := proc.EnsureHostGuardBin(peerHome); herr == nil {
		eopts.HostGuardBin = hbin
	}
	if opts.Offline {
		obin, err := proc.EnsureOfflineBin(peerHome)
		if err != nil {
			return nil, err
		}
		eopts.OfflineBin = obin
	}
	return proc.BuildChildEnv(os.Environ(), eopts), nil
}

// OutputMode declares whether an adapter streams incremental progress events to
// RawLog ("stream") or buffers output until process exit ("buffered").
func OutputMode(agent string) string {
	switch agent {
	case "claude", "codex", "dst", "opencode", "pi", "agy":
		return "stream"
	case "qoder":
		return "buffered"
	default:
		return "unknown"
	}
}

func modelForAgent(opts RunOpts, agent string) string {
	if opts.Model != "" {
		return opts.Model
	}
	if opts.Cfg != nil {
		return opts.Cfg.ModelForAgent(agent)
	}
	return strings.TrimSpace(os.Getenv("PEER_" + strings.ToUpper(agent) + "_MODEL"))
}

func setting(opts RunOpts, key, envKey string) string {
	if v := os.Getenv(envKey); v != "" {
		return v
	}
	if opts.Cfg != nil {
		return opts.Cfg.ConfigGet(key)
	}
	return ""
}

func fallbackAbortSec(opts RunOpts) int {
	if v := strings.TrimSpace(os.Getenv("PEER_FALLBACK_ABORT_SEC")); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	if opts.Cfg != nil && opts.Cfg.FallbackAbort > 0 {
		return opts.Cfg.FallbackAbort
	}
	return 15
}

func timeoutGracePolicy(timeout time.Duration) (step time.Duration, maxExt int) {
	maxExt = 5
	if raw := strings.TrimSpace(os.Getenv("PEER_TIMEOUT_MAX_EXT")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil {
			maxExt = n
		}
	}
	if maxExt <= 0 {
		return 0, 0
	}
	if raw := strings.TrimSpace(os.Getenv("PEER_TIMEOUT_GRACE_SEC")); raw != "" {
		if ms, err := time.ParseDuration(raw); err == nil && ms > 0 {
			return ms, maxExt
		}
		if sec, err := strconv.Atoi(raw); err == nil && sec > 0 {
			return time.Duration(sec) * time.Second, maxExt
		}
		return 0, 0
	}
	// Only auto-enable shorter tracking timers for real runs (>= 60s timeout)
	// so short deterministic timeout tests stay exact unless opted in.
	if timeout < 60*time.Second {
		return 0, 0
	}
	step = 60 * time.Second
	if half := timeout / 2; half < step {
		step = half
	}
	return step, maxExt
}

func writeTimeoutTrackingPhase(lockDir, rawLog string) {
	if lockDir == "" {
		return
	}
	var sb strings.Builder
	sb.WriteString("phase=timeout_tracking\n")
	if rawLog != "" {
		sb.WriteString("raw_file=")
		sb.WriteString(filepath.Base(rawLog))
		sb.WriteByte('\n')
	}
	sb.WriteString("updated=")
	sb.WriteString(strconv.FormatInt(time.Now().Unix(), 10))
	sb.WriteByte('\n')
	_ = store.AtomicWriteFile(filepath.Join(lockDir, "phase"), []byte(sb.String()), 0o644)
}

func runCommand(opts RunOpts, env []string, name string, args []string, watcher func(context.Context, func())) (proc.ExecResult, error) {
	raw := opts.RawLog
	if err := os.MkdirAll(filepath.Dir(raw), 0o755); err != nil {
		return proc.ExecResult{ExitCode: 127}, err
	}
	f, err := os.OpenFile(raw, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return proc.ExecResult{ExitCode: 127}, err
	}
	defer f.Close()

	bin := lookPathInEnv(name, env)
	if bin == "" {
		bin = name
	}
	timeout := 1800 * time.Second
	if opts.Cfg != nil && opts.Cfg.TimeoutSec > 0 {
		timeout = time.Duration(opts.Cfg.TimeoutSec) * time.Second
	}
	roundsDir := ""
	if opts.Cfg != nil {
		roundsDir = opts.Cfg.RoundsDir()
	}
	ctx := opts.Ctx
	if ctx == nil {
		ctx = context.Background()
	}

	var onTimeoutCheck func(elapsed time.Duration, extensions int) time.Duration
	if graceStep, maxExt := timeoutGracePolicy(timeout); graceStep > 0 && maxExt > 0 {
		var lastSize int64
		var lastMtime time.Time
		onTimeoutCheck = func(elapsed time.Duration, extensions int) time.Duration {
			if extensions >= maxExt {
				return 0
			}
			st, statErr := os.Stat(raw)
			if statErr != nil || st.Size() <= 0 {
				return 0
			}
			active := false
			if extensions == 0 {
				// First soft-timeout check: active if output was written within the recent grace window.
				active = time.Since(st.ModTime()) <= graceStep
			} else {
				// Subsequent short-timer checks: active only if output actually progressed since last check.
				active = st.Size() > lastSize || st.ModTime().After(lastMtime)
			}
			if !active {
				return 0
			}
			lastSize = st.Size()
			lastMtime = st.ModTime()
			writeTimeoutTrackingPhase(opts.LockDir, raw)
			if opts.Stderr != nil {
				fmt.Fprintf(
					opts.Stderr,
					"[peer] %s 已达 %ds 软超时但仍在持续输出，改用 %s 短定时器继续追踪（第 %d/%d 次）\n",
					opts.Agent,
					int(elapsed.Seconds()),
					graceStep.Round(time.Millisecond),
					extensions+1,
					maxExt,
				)
			}
			return graceStep
		}
	}

	res, err := proc.ExecWithTimeout(ctx, bin, args, proc.ExecOpts{
		Dir:            opts.CWD,
		Env:            env,
		Stdout:         f,
		Stderr:         f,
		Timeout:        timeout,
		LockDir:        opts.LockDir,
		RoundsDir:      roundsDir,
		Watcher:        watcher,
		OnTimeoutCheck: onTimeoutCheck,
	})
	_ = f.Close()
	return res, err
}

func lookPathInEnv(name string, env []string) string {
	if strings.ContainsRune(name, os.PathSeparator) {
		return name
	}
	pathVal, ok := "", false
	for _, kv := range env {
		if k, v, found := strings.Cut(kv, "="); found && k == "PATH" {
			pathVal, ok = v, true
		}
	}
	if !ok {
		pathVal = os.Getenv("PATH")
	}
	for _, dir := range filepath.SplitList(pathVal) {
		if dir == "" {
			dir = "."
		}
		p := filepath.Join(dir, name)
		if st, err := os.Stat(p); err == nil && !st.IsDir() && st.Mode()&0o111 != 0 {
			return p
		}
	}
	return ""
}

func setEnvVar(env []string, key, val string) []string {
	prefix := key + "="
	out := make([]string, 0, len(env)+1)
	for _, kv := range env {
		if strings.HasPrefix(kv, prefix) {
			continue
		}
		out = append(out, kv)
	}
	return append(out, prefix+val)
}

func unsetEnvVars(env []string, keys ...string) []string {
	drop := make(map[string]bool, len(keys))
	for _, k := range keys {
		drop[k] = true
	}
	out := make([]string, 0, len(env))
	for _, kv := range env {
		if k, _, ok := strings.Cut(kv, "="); ok && drop[k] {
			continue
		}
		out = append(out, kv)
	}
	return out
}

func stderrOf(opts RunOpts) io.Writer {
	if opts.Stderr != nil {
		return opts.Stderr
	}
	return os.Stderr
}

func cleanSidecars(opts RunOpts) {
	_ = os.Remove(opts.RawLog + ".answer")
	_ = os.Remove(opts.RawLog + ".err")
}

func writeText(path, content string) {
	_ = os.WriteFile(path, []byte(content), 0o644)
}

func appendText(path, content string) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = f.WriteString(content)
}

func makeRunResult(opts RunOpts, session string, rc int, timedOut bool) RunResult {
	ans, _ := os.ReadFile(opts.RawLog + ".answer")
	return RunResult{
		Session:    session,
		Answer:     string(ans),
		AnswerFile: opts.RawLog + ".answer",
		ExitCode:   rc,
		TimedOut:   timedOut,
	}
}

func splitModelEffort(spec string) (string, string) {
	if i := strings.IndexByte(spec, '#'); i >= 0 {
		return spec[:i], spec[i+1:]
	}
	return spec, ""
}

func uuidV4Lower() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		now := time.Now().UnixNano()
		for i := range b {
			b[i] = byte(now >> (uint(i%8) * 8))
		}
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// parseJSONMap parses a trimmed JSON line; ok is false on non-object/invalid JSON.
func parseJSONMap(line string) (map[string]any, bool) {
	var v any
	if err := json.Unmarshal([]byte(line), &v); err != nil {
		return nil, false
	}
	m, ok := v.(map[string]any)
	return m, ok
}

func jsonStringify(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return fmt.Sprint(v)
	}
	return string(b)
}

func pyTruthy(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case string:
		return x != ""
	case float64:
		return x != 0
	case []any:
		return len(x) > 0
	case map[string]any:
		return len(x) > 0
	default:
		return true
	}
}

func fieldStr(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	if s, ok := m[key].(string); ok {
		return s
	}
	return ""
}

func fieldMap(m map[string]any, key string) map[string]any {
	if m == nil {
		return nil
	}
	if mm, ok := m[key].(map[string]any); ok {
		return mm
	}
	return nil
}

// forEachLogLine streams path line by line with a bufio.Reader so JSONL logs of
// any size never load fully into memory, while arbitrarily long lines still parse.
func forEachLogLine(path string, fn func(line string)) {
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	r := bufio.NewReaderSize(f, 64*1024)
	for {
		line, err := r.ReadString('\n')
		if line != "" {
			fn(strings.TrimSuffix(line, "\n"))
		}
		if err != nil {
			return
		}
	}
}

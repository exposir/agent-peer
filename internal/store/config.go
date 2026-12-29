// [INPUT]: 依赖标准库 os/filepath/regexp/strconv 与 ~/.peer/config 键值文件
// [OUTPUT]: 提供 AgentOrder 优先级真源、Config 运行时配置加载器（含 default_agent 优先级解析）、Agent 别名归一化与根话题追溯方法
// [POS]: internal/store 的全局配置与路径命名规范底座，被全部业务包引用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package store

import (
	"bufio"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// AgentOrder is the single source of truth for agent fallback priority.
var AgentOrder = []string{"claude", "codex", "qoder", "dst", "opencode", "pi", "agy"}

var (
	topicRe    = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
	scopeRe    = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
	resourceRe = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
	tagRe      = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
)

// Config holds runtime paths and environment settings.
type Config struct {
	PeerHome       string
	SelfBin        string
	TimeoutSec     int
	MaxParallel    int
	WaitSec        int
	WaitStepSec    int
	WaitPollSec    float64
	GCDays         int
	ForkLines      int
	ForkChars      int
	FallbackAbort  int
	DiscussTimeout int
	SpawnTimeout   int
	RoundModel     string
}

// LoadConfig resolves PEER_HOME (including one-time ~/.agent-peer migration) and defaults.
func LoadConfig() *Config {
	home, _ := os.UserHomeDir()
	peerHome := os.Getenv("PEER_HOME")
	if peerHome == "" {
		newDir := filepath.Join(home, ".peer")
		oldDir := filepath.Join(home, ".agent-peer")
		if _, errNew := os.Lstat(newDir); os.IsNotExist(errNew) {
			if st, errOld := os.Lstat(oldDir); errOld == nil && st.IsDir() && (st.Mode()&os.ModeSymlink) == 0 {
				if os.Rename(oldDir, newDir) == nil {
					_ = os.Symlink(".peer", oldDir)
				}
			}
		}
		peerHome = newDir
	}

	selfBin := os.Getenv("PEER_BIN")
	if selfBin == "" {
		if exe, err := os.Executable(); err == nil {
			if realExe, err2 := filepath.EvalSymlinks(exe); err2 == nil {
				selfBin = realExe
			} else {
				selfBin = exe
			}
		}
	}

	return &Config{
		PeerHome:       peerHome,
		SelfBin:        selfBin,
		TimeoutSec:     envInt("PEER_TIMEOUT", 1800),
		MaxParallel:    envInt("PEER_MAX_PARALLEL", 32),
		WaitSec:        envInt("PEER_WAIT", 3600),
		WaitStepSec:    envInt("PEER_WAIT_STEP", 2),
		WaitPollSec:    envFloat("PEER_WAIT_POLL", 2.0),
		GCDays:         envInt("PEER_GC_DAYS", 1),
		ForkLines:      envInt("PEER_FORK_LINES", 200),
		ForkChars:      envInt("PEER_FORK_CHARS", 16000),
		FallbackAbort:  envInt("PEER_FALLBACK_ABORT_SEC", 15),
		DiscussTimeout: envInt("PEER_DISCUSS_TIMEOUT", 600),
		SpawnTimeout:   envInt("PEER_SPAWN_TIMEOUT", 600),
	}
}

func envInt(name string, def int) int {
	v := strings.TrimSpace(os.Getenv(name))
	if v == "" {
		return def
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return def
	}
	return n
}

func envFloat(name string, def float64) float64 {
	v := strings.TrimSpace(os.Getenv(name))
	if v == "" {
		return def
	}
	f, err := strconv.ParseFloat(v, 64)
	if err != nil {
		return def
	}
	return f
}

// ConfigGet reads key=value from $PEER_HOME/config.
func (c *Config) ConfigGet(key string) string {
	f, err := os.Open(filepath.Join(c.PeerHome, "config"))
	if err != nil {
		return ""
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	val := ""
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		idx := strings.IndexByte(line, '=')
		if idx < 0 {
			continue
		}
		k := strings.TrimSpace(line[:idx])
		if k == key {
			v := strings.TrimSpace(line[idx+1:])
			v = strings.Trim(v, `"'`)
			val = v
		}
	}
	return val
}

// NormalizeAgent maps agent aliases to canonical names.
func NormalizeAgent(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "claude", "claude-code", "claudecode":
		return "claude", nil
	case "codex", "codex-cli":
		return "codex", nil
	case "qoder", "qodercli":
		return "qoder", nil
	case "dst", "dsh", "dsh-tui":
		return "dst", nil
	case "opencode", "oc":
		return "opencode", nil
	case "pi":
		return "pi", nil
	case "agy", "antigravity", "agy-cli":
		return "agy", nil
	default:
		return "", fmt.Errorf("不支持的 agent：%s（支持 claude / codex / qoder / dst / opencode / pi / agy）", raw)
	}
}

// AgentCLI returns the executable name for a canonical agent.
func AgentCLI(agent string) string {
	switch agent {
	case "qoder":
		return "qodercli"
	case "dst":
		return "dsh"
	default:
		return agent
	}
}

// AgentPriority resolves agent fallback priority, placing PEER_DEFAULT_AGENT
// or ~/.peer/config default_agent ahead of AgentOrder when valid.
func (c *Config) AgentPriority() []string {
	raw := strings.TrimSpace(os.Getenv("PEER_DEFAULT_AGENT"))
	if raw == "" && c != nil {
		raw = strings.TrimSpace(c.ConfigGet("default_agent"))
	}
	if raw != "" {
		if preferred, err := NormalizeAgent(raw); err == nil {
			out := make([]string, 0, len(AgentOrder))
			out = append(out, preferred)
			for _, ag := range AgentOrder {
				if ag != preferred {
					out = append(out, ag)
				}
			}
			return out
		}
	}
	out := make([]string, len(AgentOrder))
	copy(out, AgentOrder)
	return out
}

// ModelForAgent resolves model override priority:
// RoundModel > PEER_<AGENT>_MODEL > ~/.peer/config <agent>_model > ""
func (c *Config) ModelForAgent(agent string) string {
	if c.RoundModel != "" {
		return c.RoundModel
	}
	envKey := "PEER_" + strings.ToUpper(agent) + "_MODEL"
	if v := strings.TrimSpace(os.Getenv(envKey)); v != "" {
		return v
	}
	return c.ConfigGet(agent + "_model")
}

// CheckTopic validates topic names (preventing path traversal).
func CheckTopic(name string) error {
	if name == "" || name == "." || name == ".." || !topicRe.MatchString(name) {
		return fmt.Errorf("无效话题名：%s（只能含字母、数字、点、下划线、连字符）", name)
	}
	return nil
}

// CheckScope validates scope names (empty allowed meaning unscoped).
func CheckScope(scope string) error {
	if scope == "" {
		return nil
	}
	if scope == "." || scope == ".." || !scopeRe.MatchString(scope) {
		return fmt.Errorf("无效作用域：%s（只能含字母、数字、点、下划线、连字符）", scope)
	}
	return nil
}

// CheckTag validates branch name tags.
func CheckTag(tag string) error {
	if tag == "" {
		return nil
	}
	if !tagRe.MatchString(tag) {
		return fmt.Errorf("分支标签只能用字母、数字、下划线、连字符：%s", tag)
	}
	return nil
}

// CheckUses validates comma-separated exclusive resource names.
func CheckUses(uses string) error {
	if uses == "" {
		return nil
	}
	for _, r := range strings.Split(uses, ",") {
		r = strings.TrimSpace(r)
		if r == "" || r == "." || r == ".." || !resourceRe.MatchString(r) {
			return fmt.Errorf("无效资源名：%s（只能含字母、数字、点、下划线、连字符）", r)
		}
	}
	return nil
}

// CheckCWD verifies working directory exists.
func CheckCWD(cwd string) error {
	st, err := os.Stat(cwd)
	if err != nil || !st.IsDir() {
		return fmt.Errorf("工作目录不存在：%s", cwd)
	}
	return nil
}

func NowCompact() string {
	return time.Now().Format("2006-01-02 15:04")
}

func NowISO() string {
	return time.Now().Format(time.RFC3339)
}

func (c *Config) TopicDir(topic string) string {
	return filepath.Join(c.PeerHome, "topics", topic)
}

func (c *Config) CurrentFile(scope, name string) string {
	return filepath.Join(c.PeerHome, "current", scope, name)
}

func (c *Config) ResDir(resource string) string {
	return filepath.Join(c.PeerHome, "res", resource)
}

func (c *Config) RoundsDir() string {
	return filepath.Join(c.PeerHome, "rounds")
}

func (c *Config) WorktreesDir() string {
	return filepath.Join(c.PeerHome, "worktrees")
}

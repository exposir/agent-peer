// [INPUT]: 依赖标准库 fmt/os/filepath/regexp/strings 与 internal/store 宿主会话检测器
// [OUTPUT]: 提供话题/作用域/资源锁名统一校验、宿主默认作用域推断、文件存在性探测与 meta 键值读取辅助
// [POS]: internal/cmd 的跨子命令共享基础设施层，消除 core/branch/board/multi/ops 间的重复校验与环境探测逻辑
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package cmd

import (
	"fmt"
	"os"
	"regexp"
	"strings"

	"github.com/exposir/agent-peer/internal/store"
)

var (
	cmdValidNameRe = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
	cmdValidUsesRe = regexp.MustCompile(`^[a-z0-9_-]+(,[a-z0-9_-]+)*$`)
	cmdDigitsOnly  = regexp.MustCompile(`^[0-9]+$`)
)

func validateTopicName(topic string) error {
	if topic == "" || topic == "." || topic == ".." || !cmdValidNameRe.MatchString(topic) {
		return fmt.Errorf("话题名只能用字母、数字、点、下划线、连字符（不能是 . 或 ..）：%s", topic)
	}
	return nil
}

func validateScopeName(scope string) error {
	if scope == "" || scope == "." || scope == ".." || !cmdValidNameRe.MatchString(scope) {
		return fmt.Errorf("作用域只能用字母、数字、点、下划线、连字符（不能是 . 或 ..）：%s", scope)
	}
	return nil
}

func validateUsesSpec(uses string) error {
	if uses == "" {
		return nil
	}
	if !cmdValidUsesRe.MatchString(uses) {
		return fmt.Errorf("--uses 只能是逗号分隔的小写资源名（如 phone,deploy）：%s", uses)
	}
	return nil
}

func checkTopicOrErr(a *App, topic string) bool {
	if err := validateTopicName(topic); err != nil {
		a.errf("peer: %s", err)
		return false
	}
	return true
}

func checkScopeOrErr(a *App, scope string) bool {
	if err := validateScopeName(scope); err != nil {
		a.errf("peer: %s", err)
		return false
	}
	return true
}

func checkUsesOrErr(a *App, uses string) bool {
	if err := validateUsesSpec(uses); err != nil {
		a.errf("peer: %s", err)
		return false
	}
	return true
}

// detectedHostScope mirrors peer.sh detected_scope: PEER_SCOPE wins (including empty),
// otherwise host detection, otherwise "" when no host session is present.
func detectedHostScope() string {
	if v, ok := os.LookupEnv("PEER_SCOPE"); ok {
		return v
	}
	hi := store.DetectHost()
	if hi.Host == "" || hi.SID == "" {
		return ""
	}
	if hi.Host == "claude" {
		return hi.SID
	}
	return hi.Host + "-" + hi.SID
}

// defaultHostScope returns detectedHostScope() or "default" when empty.
func defaultHostScope() string {
	if s := detectedHostScope(); s != "" {
		return s
	}
	return "default"
}

// resolvePeerFrom returns PEER_FROM if set, else host name (when PEER_SCOPE is unset), else "user".
func resolvePeerFrom() string {
	if v := os.Getenv("PEER_FROM"); v != "" {
		return v
	}
	if _, set := os.LookupEnv("PEER_SCOPE"); !set {
		if hi := store.DetectHost(); hi.Host != "" {
			return hi.Host
		}
	}
	return "user"
}

func dirExists(p string) bool {
	if p == "" {
		return false
	}
	st, err := os.Stat(p)
	return err == nil && st.IsDir()
}

func nonDirExists(p string) bool {
	if p == "" {
		return false
	}
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func regularFileExists(p string) bool {
	if p == "" {
		return false
	}
	st, err := os.Stat(p)
	return err == nil && st.Mode().IsRegular()
}

func pathExists(p string) bool {
	if p == "" {
		return false
	}
	_, err := os.Stat(p)
	return err == nil
}

func readFileTrimRightNL(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimRight(string(b), "\n")
}

func readKVFirstValue(path, key string) string {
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

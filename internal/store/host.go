// [INPUT]: 依赖标准库 os/exec（ps 父进程链回溯）、regexp 与环境变量探测
// [OUTPUT]: 提供 HostInfo 与 DetectHost 父进程链宿主 Agent（claude/codex/qoder/agy 等）及会话 ID 自动识别器
// [POS]: internal/store 的宿主会话归属探测层，支撑默认作用域隔离与看板主从分组
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package store

import (
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

var nonSafeRe = regexp.MustCompile(`[^A-Za-z0-9._-]+`)

// HostInfo holds detected parent agent host and session id.
type HostInfo struct {
	Host string
	SID  string
}

// DetectHost walks the PPID chain to identify the nearest agent host.
func DetectHost() HostInfo {
	p := os.Getppid()
	claudePID, _ := strconv.Atoi(os.Getenv("CLAUDE_PID"))
	qoderPID, _ := strconv.Atoi(os.Getenv("QODER_PID"))

	for p > 1 {
		out, err := exec.Command("ps", "-o", "ppid=,args=", "-p", strconv.Itoa(p)).Output()
		if err != nil {
			break
		}
		line := strings.TrimSpace(string(out))
		if line == "" {
			break
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			break
		}
		ppid, err := strconv.Atoi(fields[0])
		if err != nil {
			break
		}
		candidates := []string{fields[1]}
		if len(fields) >= 3 {
			candidates = append(candidates, fields[2])
		}
		for _, cand := range candidates {
			h := filepath.Base(cand)
			h = strings.TrimSuffix(h, ".exe")
			if claudePID > 0 && p == claudePID {
				h = "claude"
			}
			if qoderPID > 0 && p == qoderPID {
				h = "qodercli"
			}
			id := ""
			switch h {
			case "claude":
				id = firstNonEmpty(os.Getenv("CLAUDE_CODE_SESSION_ID"), os.Getenv("CLAUDE_SESSION_ID"))
			case "codex":
				id = firstNonEmpty(os.Getenv("CODEX_THREAD_ID"), os.Getenv("CODEX_SESSION_ID"))
			case "opencode":
				id = os.Getenv("OPENCODE_SESSION_ID")
			case "pi":
				id = os.Getenv("PI_SESSION_ID")
			case "agy", "antigravity":
				h = "agy"
				id = os.Getenv("ANTIGRAVITY_CONVERSATION_ID")
			case "qodercli":
				h = "qoder"
				id = "pid" + strconv.Itoa(p)
			case "dsh", "dsh-tui", "dst":
				h = "dst"
				id = firstNonEmpty(os.Getenv("DSH_SESSION_ID"), "pid"+strconv.Itoa(p))
			default:
				continue
			}
			if id != "" {
				return HostInfo{
					Host: h,
					SID:  nonSafeRe.ReplaceAllString(id, "_"),
				}
			}
		}
		if ppid == p {
			break
		}
		p = ppid
	}
	return HostInfo{}
}

// DefaultScope returns the active scope honoring PEER_SCOPE (including explicit empty).
func DefaultScope() string {
	if v, ok := os.LookupEnv("PEER_SCOPE"); ok {
		return v
	}
	hi := DetectHost()
	if hi.SID == "" {
		return "default"
	}
	if hi.Host == "claude" {
		return hi.SID
	}
	return hi.Host + "-" + hi.SID
}

// PeerFrom returns the human/host sender label for transcripts and board posts.
func PeerFrom() string {
	if v := strings.TrimSpace(os.Getenv("PEER_FROM")); v != "" {
		return v
	}
	hi := DetectHost()
	if hi.Host != "" {
		return hi.Host
	}
	return "user"
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

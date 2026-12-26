// [INPUT]: 依赖标准库 strings 与同包 MailItem/Mode 类型定义
// [OUTPUT]: 导出 ParseMode、IsWakeWorthyKind、HasWakeWorthyMail 与 IsUrgentLeadMail 同构唤醒裁决函数
// [POS]: pkg/peercore/orchestrator 的跨产品统一唤醒与防风暴策略层，供 agent-peer 与 agent-ensemble 共同遵循
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package orchestrator

import "strings"

// ParseMode normalizes a mode string into ModeSwarm or ModeTeam.
func ParseMode(raw string) (Mode, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "swarm":
		return ModeSwarm, true
	case "team", "lead":
		return ModeTeam, true
	default:
		return ModeSwarm, false
	}
}

// IsWakeWorthyKind returns false for courtesy/status kinds that should never trigger a reply loop.
func IsWakeWorthyKind(kind string) bool {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "ack", "noop", "heartbeat", "status", "fork", "merge", "converge":
		return false
	default:
		return true
	}
}

// HasWakeWorthyMail reports whether any unread post should hot-wake a peer worker.
func HasWakeWorthyMail(unread []MailItem) bool {
	for _, m := range unread {
		if m.NoWake {
			continue
		}
		if IsWakeWorthyKind(m.Kind) {
			return true
		}
	}
	return false
}

// IsUrgentLeadMail reports whether unread mail warrants interrupting Lead before team quiescence.
func IsUrgentLeadMail(unread []MailItem) bool {
	for _, m := range unread {
		if m.NoWake {
			continue
		}
		if m.From == "human" || strings.HasPrefix(m.From, "schedule:") {
			return true
		}
		switch strings.ToLower(strings.TrimSpace(m.Kind)) {
		case "question", "blocker", "escalation":
			return true
		}
	}
	return false
}

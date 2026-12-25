// [INPUT]: 依赖标准库 os、regexp、strings 与同包 tail.go 的 ReadTail/DropPartialFirstLine
// [OUTPUT]: 提供 StripANSI、DetectQuotaError 与 WatchLogQuotaStall 实时日志配额限流与静默卡死探测器
// [POS]: internal/proc 的配额限流识别层，以 64KB 有界尾读扫描日志，辅助 adapter 在 429/额度耗尽时熔断降级
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package proc

import (
	"os"
	"regexp"
	"strings"
)

var (
	ansiRe = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]`)
	// 1:1 with peer.sh QUOTA_RE (matched case-insensitively).
	quotaRe = regexp.MustCompile(`(?i)usage[ _-]?limit|rate[ _-]?limit|quota|too many requests|429|insufficient[ _-]?credit|limit[ _-]?reached|out of credits|credit balance|spend[ _-]?limit|budget[ _-]?exceeded`)
	// 1:1 with peer.sh TOOL_EVENT_RE (case-sensitive).
	toolEventRe   = regexp.MustCompile(`"type"[[:space:]]*:[[:space:]]*"(command_execution|mcp_tool_call|tool_use|agent_message|reasoning)"`)
	whitespaceRe  = regexp.MustCompile(`^[[:space:]]*$`)
	quotaScanRows = 30
)

// StripANSI mirrors `strip_ansi`: sed -E 's/\x1B\[[0-9;?]*[ -\/]*[@-~]//g; s/\r$//'
func StripANSI(s string) string {
	s = ansiRe.ReplaceAllString(s, "")
	lines := strings.Split(s, "\n")
	for i, ln := range lines {
		lines[i] = strings.TrimSuffix(ln, "\r")
	}
	return strings.Join(lines, "\n")
}

// DiagFile returns $raw.err when it exists, otherwise $raw.
func DiagFile(rawLog string) string {
	if st, err := os.Stat(rawLog + ".err"); err == nil && !st.IsDir() {
		return rawLog + ".err"
	}
	return rawLog
}

func splitLinesPreserveEnd(data []byte) []string {
	if len(data) == 0 {
		return nil
	}
	s := string(data)
	parts := strings.Split(s, "\n")
	if strings.HasSuffix(s, "\n") {
		parts = parts[:len(parts)-1]
	}
	return parts
}

// QuotaLine mirrors peer.sh quota_line():
// tail -n 30 diag_file | grep -vE TOOL_EVENT_RE | grep -vxFf <prompt non-blank lines> | grep -m1 -iE QUOTA_RE
func QuotaLine(rawLog, prompt string) string {
	diag := DiagFile(rawLog)
	st, err := os.Stat(diag)
	if err != nil || st.IsDir() {
		return ""
	}
	b, err := ReadTail(diag, TailReadBytes)
	if err != nil {
		return ""
	}
	if st.Size() > TailReadBytes {
		b = DropPartialFirstLine(b)
	}
	lines := splitLinesPreserveEnd(b)
	if len(lines) > quotaScanRows {
		lines = lines[len(lines)-quotaScanRows:]
	}
	echo := map[string]bool{}
	for _, pl := range strings.Split(prompt, "\n") {
		if whitespaceRe.MatchString(pl) {
			continue
		}
		echo[pl] = true
	}
	for _, ln := range lines {
		if toolEventRe.MatchString(ln) {
			continue
		}
		if echo[ln] {
			continue
		}
		if quotaRe.MatchString(ln) {
			return ln
		}
	}
	return ""
}

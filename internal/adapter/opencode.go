// [INPUT]: 依赖 os/exec、internal/store 与同包 adapter.go 执行底座
// [OUTPUT]: 提供 runOpencode 适配器与 opencodeSessionExists 校验器，执行会话存在性预检与 JSON 事件提取
// [POS]: internal/adapter 的 OpenCode CLI 专用适配实现，由 Dispatch 按 agent=opencode 路由调用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package adapter

import (
	"fmt"
	"os"
	"os/exec"
	"strings"

	"github.com/exposir/agent-peer/internal/store"
)

func opencodeSessionExists(opts RunOpts, env []string, session string) bool {
	bin := lookPathInEnv("opencode", env)
	if bin == "" {
		bin = "opencode"
	}
	cmd := exec.Command(bin, "session", "export", "--standalone", session)
	cmd.Dir = opts.CWD
	cmd.Env = env
	return cmd.Run() == nil
}

func runOpencode(opts RunOpts, env []string, model string) (RunResult, error) {
	cleanSidecars(opts)
	if opts.Session != "" && !opencodeSessionExists(opts, env, opts.Session) {
		writeText(opts.RawLog, fmt.Sprintf("peer: opencode 找不到会话 %s，话题会话号保持不变\n", opts.Session))
		writeText(opts.RawLog+".answer", "")
		return makeRunResult(opts, opts.Session, 1, false), nil
	}

	args := []string{"run", "--standalone", "--auto", "--format", "json"}
	if opts.Readonly {
		fmt.Fprintln(stderrOf(opts), "peer: 提示：opencode 暂不支持原生只读沙箱，--readonly 仅靠提示词约束")
	}
	if model != "" {
		args = append(args, "--model", model)
	}
	if opts.Session != "" {
		args = append(args, "-s", opts.Session)
	}
	args = append(args, opts.Prompt)

	res, err := runCommand(opts, env, "opencode", args, nil)
	if err != nil {
		return makeRunResult(opts, opts.Session, res.ExitCode, res.TimedOut), err
	}
	rc := res.ExitCode
	orc := rc

	got, parseErr, usage := parseOpencodeOutput(opts)
	if parseErr && rc == 0 {
		rc = 1
	}
	if orc != 0 {
		appendText(opts.RawLog+".err", fmt.Sprintf("peer: opencode 退出码 %d\n", orc))
	}
	session := opts.Session
	if session == "" {
		session = got
	}
	rr := makeRunResult(opts, session, rc, res.TimedOut)
	rr.Usage = finalizeUsage(usage, model)
	return rr, nil
}

func parseOpencodeOutput(opts RunOpts) (string, bool, *store.UsageRecord) {
	raw, _ := os.ReadFile(opts.RawLog)
	sid := ""
	texts := map[string][]string{}
	last := ""
	hasLast := false
	var errs []string
	errFlag := false

	for _, line := range strings.Split(string(raw), "\n") {
		d, ok := parseJSONMap(line)
		if !ok {
			if strings.TrimSpace(line) != "" {
				errs = append(errs, strings.TrimRight(line, "\r\n"))
			}
			continue
		}
		if s := fieldStr(d, "sessionID"); s != "" {
			sid = s
		}
		t := fieldStr(d, "type")
		if t == "error" {
			errFlag = true
			errs = append(errs, jsonStringify(d["error"]))
		}
		if t == "text" {
			p := fieldMap(d, "part")
			if txt := fieldStr(p, "text"); txt != "" {
				last = fieldStr(p, "messageID")
				hasLast = true
				texts[last] = append(texts[last], txt)
			}
		}
	}

	if hasLast {
		writeText(opts.RawLog+".answer", strings.Join(texts[last], "\n"))
	} else {
		writeText(opts.RawLog+".answer", "")
	}
	var sb strings.Builder
	for _, e := range errs {
		sb.WriteString(e)
		sb.WriteByte('\n')
	}
	writeText(opts.RawLog+".err", sb.String())
	return sid, errFlag, scanCompatUsage(raw)
}

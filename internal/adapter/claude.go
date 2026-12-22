package adapter

import (
	"fmt"
	"os"
	"strings"
)

func runClaude(opts RunOpts, env []string, model string) (RunResult, error) {
	cleanSidecars(opts)
	args := []string{"-p", "--output-format", "json", "--dangerously-skip-permissions"}
	if opts.Readonly {
		args = append(args, "--disallowedTools", "Write,Edit,NotebookEdit")
	}
	if model != "" {
		m, eff := splitModelEffort(model)
		if m != "" {
			args = append(args, "--model", m)
		}
		if eff != "" {
			args = append(args, "--effort", eff)
		}
	}
	if opts.Session != "" {
		args = append(args, "--resume", opts.Session)
	}
	args = append(args, "--", opts.Prompt)

	res, err := runCommand(opts, env, "claude", args, nil)
	if err != nil {
		return makeRunResult(opts, opts.Session, res.ExitCode, res.TimedOut), err
	}
	rc := res.ExitCode
	crc := rc

	got, parseFail := parseClaudeOutput(opts)
	if parseFail && rc == 0 {
		rc = 1
	}
	if crc != 0 {
		appendText(opts.RawLog+".err", fmt.Sprintf("peer: claude 退出码 %d\n", crc))
	}
	if opts.Session != "" && got != "" && got != opts.Session {
		appendText(opts.RawLog+".err", fmt.Sprintf("peer: claude 没有接上会话 %s（返回的是 %s），话题会话号保持不变\n", opts.Session, got))
		if rc == 0 {
			rc = 1
		}
	}
	session := opts.Session
	if session == "" {
		session = got
	}
	return makeRunResult(opts, session, rc, res.TimedOut), nil
}

func parseClaudeOutput(opts RunOpts) (string, bool) {
	raw, _ := os.ReadFile(opts.RawLog)
	sid, text := "", ""
	var errs []string
	found, errFlag := false, false

	for _, line := range strings.Split(string(raw), "\n") {
		s := strings.TrimSpace(line)
		if s == "" {
			continue
		}
		var d map[string]any
		if strings.HasPrefix(s, "{") {
			if m, ok := parseJSONMap(s); ok {
				d = m
			}
		}
		if d == nil {
			errs = append(errs, s)
			continue
		}
		if fieldStr(d, "type") != "result" {
			continue
		}
		found = true
		if v := fieldStr(d, "session_id"); v != "" {
			sid = v
		}
		if pyTruthy(d["is_error"]) {
			errFlag = true
			m := d["result"]
			if !pyTruthy(m) {
				m = d["error"]
			}
			if !pyTruthy(m) {
				m = ""
			}
			msg := ""
			if str, ok := m.(string); ok {
				msg = str
			} else if pyTruthy(m) {
				msg = jsonStringify(m)
			}
			if msg != "" {
				errs = append(errs, msg)
			} else {
				errs = append(errs, jsonStringify(d))
			}
		} else if str, ok := d["result"].(string); ok {
			text = str
		}
	}

	if found && !errFlag {
		writeText(opts.RawLog+".answer", text)
	}
	parseFail := errFlag || !found
	if parseFail {
		var sb strings.Builder
		for _, e := range errs {
			sb.WriteString(e)
			sb.WriteByte('\n')
		}
		writeText(opts.RawLog+".err", sb.String())
	}
	return sid, parseFail
}

// [INPUT]: 依赖 path/filepath、internal/store 与同包 adapter.go 执行底座
// [OUTPUT]: 提供 runPi 适配器与 piSessionExists 会话文件定位器，对接 pi JSON 模式与会话目录树检索
// [POS]: internal/adapter 的 Pi Agent CLI 专用适配实现，由 Dispatch 按 agent=pi 路由调用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package adapter

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/exposir/agent-peer/internal/store"
)

func piSessionExists(id string) bool {
	root := os.Getenv("PI_SESSION_DIR")
	if root == "" {
		if h, err := os.UserHomeDir(); err == nil {
			root = filepath.Join(h, ".pi", "agent", "sessions")
		}
	}
	st, err := os.Stat(root)
	if err != nil || !st.IsDir() {
		return false
	}
	suffix := "_" + id + ".jsonl"
	found := false
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if !d.IsDir() && strings.HasSuffix(d.Name(), suffix) {
			found = true
			return fs.SkipAll
		}
		return nil
	})
	return found
}

func runPi(opts RunOpts, env []string, model string) (RunResult, error) {
	cleanSidecars(opts)
	if opts.Session != "" && !piSessionExists(opts.Session) {
		writeText(opts.RawLog, fmt.Sprintf("peer: pi 找不到会话 %s，话题会话号保持不变\n", opts.Session))
		writeText(opts.RawLog+".answer", "")
		return makeRunResult(opts, opts.Session, 1, false), nil
	}

	args := []string{"-p", "--mode", "json"}
	if opts.Readonly {
		args = append(args, "--tools", "read,grep,find,ls")
	}
	if model != "" {
		args = append(args, "--model", model)
	}
	session := opts.Session
	if session == "" {
		session = uuidV4Lower()
		args = append(args, "--session-id", session)
	} else {
		args = append(args, "--session", session)
	}
	if strings.HasPrefix(opts.Prompt, "-") {
		args = append(args, "--")
	}
	args = append(args, opts.Prompt)

	res, err := runCommand(opts, env, "pi", args, nil)
	if err != nil {
		return makeRunResult(opts, session, res.ExitCode, res.TimedOut), err
	}
	rc := res.ExitCode
	got, parseErr, usage := parsePiOutput(opts)
	if parseErr && rc == 0 {
		rc = 1
	}
	if opts.Session == "" {
		session = got
	}
	rr := makeRunResult(opts, session, rc, res.TimedOut)
	rr.Usage = finalizeUsage(usage, model)
	return rr, nil
}

func parsePiOutput(opts RunOpts) (string, bool, *store.UsageRecord) {
	raw, _ := os.ReadFile(opts.RawLog)
	sid := ""
	var parts []string
	errFlag := false

	for _, line := range strings.Split(string(raw), "\n") {
		s := strings.TrimSpace(line)
		if !strings.HasPrefix(s, "{") {
			if s != "" {
				appendText(opts.RawLog+".err", s+"\n")
			}
			continue
		}
		d, ok := parseJSONMap(s)
		if !ok {
			continue
		}
		t := fieldStr(d, "type")
		switch t {
		case "session":
			if id := fieldStr(d, "id"); id != "" {
				sid = id
			}
		case "error", "agent_error":
			errFlag = true
			appendText(opts.RawLog+".err", jsonStringify(d)+"\n")
		case "message_end":
			m := fieldMap(d, "message")
			if fieldStr(m, "role") == "assistant" {
				if content, ok := m["content"].([]any); ok {
					var texts []string
					anyNonEmpty := false
					for _, item := range content {
						cm, ok := item.(map[string]any)
						if !ok || fieldStr(cm, "type") != "text" {
							continue
						}
						txt := fieldStr(cm, "text")
						if txt != "" {
							anyNonEmpty = true
						}
						texts = append(texts, txt)
					}
					if anyNonEmpty {
						parts = texts
					}
				}
			}
		}
	}

	writeText(opts.RawLog+".answer", strings.Join(parts, ""))
	return sid, errFlag, scanCompatUsage(raw)
}

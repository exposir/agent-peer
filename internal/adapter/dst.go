// [INPUT]: 依赖 encoding/json、internal/store 与同包 adapter.go 执行底座
// [OUTPUT]: 提供 runDst 适配器，生成临时 profile JSON 补丁、注入模型/推理强度并解析 dst/dsh 会话输出
// [POS]: internal/adapter 的 DeepSeek Harness CLI 专用适配实现，由 Dispatch 按 agent=dst 路由调用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package adapter

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"

	"github.com/exposir/agent-peer/internal/store"
)

func runDst(opts RunOpts, env []string, model string) (RunResult, error) {
	cleanSidecars(opts)
	profile := os.Getenv("PEER_DST_PROFILE")
	if profile == "" {
		profile = "headless"
	}
	args := []string{"--profile", profile}

	var patchPath string
	if model != "" {
		m, eff := splitModelEffort(model)
		var fields []string
		addField := func(k, v string) {
			kb, _ := json.Marshal(k)
			vb, _ := json.Marshal(v)
			fields = append(fields, string(kb)+": "+string(vb))
		}
		if prov, mod, ok := strings.Cut(m, ":"); ok {
			addField("provider", prov)
			addField("model", mod)
		} else {
			addField("model", m)
		}
		if eff != "" {
			addField("reasoningEffort", eff)
		}
		payload := []byte(`[{"id": "agent-default-model", "config": {` + strings.Join(fields, ", ") + `}}]` + "\n")
		tf, err := os.CreateTemp("", "peer-dst-patch-*.json")
		if err != nil {
			return makeRunResult(opts, opts.Session, 1, false), err
		}
		patchPath = tf.Name()
		_, _ = tf.Write(payload)
		_ = tf.Close()
		defer os.Remove(patchPath)
		args = append(args, "--patch", patchPath)
	}

	pmode := "danger-full-access"
	if opts.Readonly {
		pmode = "read-only"
	}
	args = append(args, "--json", "--permission-mode", pmode, "--approval-policy", "never")
	if opts.Session != "" {
		args = append(args, "--session-id", opts.Session)
	}
	args = append(args, "--", opts.Prompt)

	res, err := runCommand(opts, env, "dsh", args, nil)
	if err != nil {
		return makeRunResult(opts, opts.Session, res.ExitCode, res.TimedOut), err
	}
	rc := res.ExitCode
	drc := rc

	got, parseErr, usage := parseDstOutput(opts)
	if parseErr && rc == 0 {
		rc = 1
	}
	if drc != 0 {
		appendText(opts.RawLog+".err", fmt.Sprintf("peer: dst 退出码 %d\n", drc))
	}
	if opts.Session != "" && got != "" && got != opts.Session {
		appendText(opts.RawLog+".err", fmt.Sprintf("peer: dst 没有接上会话 %s（返回的是 %s），话题会话号保持不变\n", opts.Session, got))
		if rc == 0 {
			rc = 1
		}
	}
	session := opts.Session
	if session == "" {
		session = got
	}
	rr := makeRunResult(opts, session, rc, res.TimedOut)
	rr.Usage = finalizeUsage(usage, model)
	return rr, nil
}

func parseDstOutput(opts RunOpts) (string, bool, *store.UsageRecord) {
	raw, _ := os.ReadFile(opts.RawLog)
	sid, finalText := "", ""
	var chunks, errs []string
	errFlag := false

	for _, line := range strings.Split(string(raw), "\n") {
		s := strings.TrimSpace(line)
		if !strings.HasPrefix(s, "{") {
			if s != "" {
				errs = append(errs, s)
			}
			continue
		}
		d, ok := parseJSONMap(s)
		if !ok {
			continue
		}
		if id := fieldStr(d, "sessionId"); id != "" {
			sid = id
		}
		switch fieldStr(d, "type") {
		case "error":
			errFlag = true
			msg := fieldStr(d, "message")
			if msg == "" {
				msg = jsonStringify(d)
			}
			errs = append(errs, msg)
		case "text":
			if txt, ok := d["text"].(string); ok {
				chunks = append(chunks, txt)
			}
		case "final":
			if r := fieldMap(d, "reason"); r != nil && fieldStr(r, "kind") == "error" {
				errFlag = true
				e := r["error"]
				if !pyTruthy(e) {
					e = r
				}
				if em, ok := e.(map[string]any); ok && fieldStr(em, "message") != "" {
					errs = append(errs, fieldStr(em, "message"))
				} else {
					errs = append(errs, jsonStringify(e))
				}
			}
			if txt, ok := d["text"].(string); ok && txt != "" {
				finalText = txt
			}
		}
	}

	if finalText != "" {
		writeText(opts.RawLog+".answer", finalText)
	} else {
		writeText(opts.RawLog+".answer", strings.Join(chunks, ""))
	}
	if len(errs) > 0 {
		var sb strings.Builder
		for _, e := range errs {
			sb.WriteString(e)
			sb.WriteByte('\n')
		}
		writeText(opts.RawLog+".err", sb.String())
	}
	return sid, errFlag, scanCompatUsage(raw)
}

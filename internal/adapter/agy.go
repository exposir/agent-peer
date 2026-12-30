// [INPUT]: 依赖 internal/store 与同包 adapter.go 通用执行/边车/模型强度拆分/流式迭代及 claude.go 的 ensemble 系统提示覆盖判定
// [OUTPUT]: 提供 runAgy 适配器，拼装 agy stream-json 参数、会话续接、只读提示与按 step_update 增量累计的用量解析
// [POS]: internal/adapter 的 Antigravity CLI 专用适配实现，由 Dispatch 按 agent=agy 路由调用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package adapter

import (
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"

	"github.com/exposir/agent-peer/internal/store"
)

func ensureAgyTokenStorageEnv(env []string) []string {
	home := ""
	for _, kv := range env {
		k, v, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}
		if k == "AGY_CLI_FORCE_FILE_TOKEN_STORAGE" && strings.TrimSpace(v) != "" {
			return env
		}
		if k == "HOME" {
			home = strings.TrimSpace(v)
		}
	}
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	if home != "" {
		tokPath := filepath.Join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token")
		if st, err := os.Stat(tokPath); err == nil && !st.IsDir() && st.Size() > 0 {
			out := make([]string, len(env), len(env)+1)
			copy(out, env)
			return append(out, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1")
		}
	}
	return env
}

func runAgy(opts RunOpts, env []string, model string) (RunResult, error) {
	cleanSidecars(opts)
	env = ensureAgyTokenStorageEnv(env)
	args := []string{"--output-format", "stream-json", "--dangerously-skip-permissions", "--disable-slash-commands"}
	if opts.Readonly {
		fmt.Fprintln(stderrOf(opts), "peer: 提示：agy 暂不支持原生只读沙箱，--readonly 仅靠提示词约束")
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
		args = append(args, "-r", opts.Session)
	}
	prompt := opts.Prompt
	if sp := strings.TrimSpace(opts.AppendSystemPrompt); sp != "" && !envHasEnsemblePromptOverride(env) {
		prompt = sp + "\n\n---\n\n" + prompt
	}
	if opts.Readonly {
		const agyReadonlyPrefix = "[PEER READONLY] 本轮以只读模式运行：严禁修改、新建、删除任何文件，严禁执行带副作用的写命令或 git 写操作，严禁调用 paseo-progress 修改宿主机进度看板；仅可读取、搜索、分析并返回结论。"
		prompt = agyReadonlyPrefix + "\n\n---\n\n" + prompt
	}
	args = append(args, "-p="+prompt)

	res, err := runCommand(opts, env, "agy", args, nil)
	if err != nil {
		return makeRunResult(opts, opts.Session, res.ExitCode, res.TimedOut), err
	}
	rc := res.ExitCode
	arc := rc

	got, parseFail, usage := parseAgyOutput(opts)
	if parseFail && rc == 0 {
		rc = 1
	}
	if arc != 0 {
		appendText(opts.RawLog+".err", fmt.Sprintf("peer: agy 退出码 %d\n", arc))
	}
	if opts.Session != "" && got != "" && got != opts.Session {
		appendText(opts.RawLog+".err", fmt.Sprintf("peer: agy 没有接上会话 %s（返回的是 %s），话题会话号保持不变\n", opts.Session, got))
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

func parseAgyOutput(opts RunOpts) (string, bool, *store.UsageRecord) {
	sid, initModel, response := "", "", ""
	var errs []string
	foundResult, errFlag := false, false
	var stepUsage store.UsageRecord
	stepUsageSet := false
	var resultUsage *store.UsageRecord

	forEachLogLine(opts.RawLog, func(line string) {
		s := strings.TrimSpace(line)
		if s == "" {
			return
		}
		d, ok := parseJSONMap(s)
		if !ok {
			errs = append(errs, s)
			return
		}
		ev := fieldStr(d, "event")
		if cid := fieldStr(d, "conversation_id"); cid != "" && sid == "" {
			sid = cid
		}
		if init := fieldMap(d, "init"); init != nil {
			if m := fieldStr(init, "model"); m != "" && initModel == "" {
				initModel = m
			}
			if cid := fieldStr(init, "conversation_id"); cid != "" && sid == "" {
				sid = cid
			}
		}
		if e, ok := d["error"]; ok && pyTruthy(e) {
			errFlag = true
			errs = append(errs, agyErrorText(e, d))
		} else if ev == "error" {
			errFlag = true
			errs = append(errs, jsonStringify(d))
		}
		switch ev {
		case "step_update":
			su := fieldMap(d, "step_update")
			if su == nil {
				return
			}
			if cid := fieldStr(su, "conversation_id"); cid != "" && sid == "" {
				sid = cid
			}
			if fieldStr(su, "state") != "DONE" {
				return
			}
			u := fieldMap(su, "usage")
			if u == nil {
				return
			}
			stepUsageSet = true
			stepUsage.InputTokens += jsonFieldNum(u, "input_tokens")
			stepUsage.OutputTokens += jsonFieldNum(u, "output_tokens")
			stepUsage.CacheReadTokens += jsonFieldNum(u, "cache_read_tokens")
			stepUsage.DurationMS += agySecondsToMS(jsonFieldFloat(su, "duration_seconds"))
		case "result":
			foundResult = true
			r := fieldMap(d, "result")
			if r == nil {
				errFlag = true
				errs = append(errs, "agy result 事件缺少 result 对象")
				return
			}
			if cid := fieldStr(r, "conversation_id"); cid != "" && sid == "" {
				sid = cid
			}
			if resp, ok := r["response"].(string); ok {
				response = resp
			}
			if e, ok := r["error"]; ok && pyTruthy(e) {
				errFlag = true
				errs = append(errs, agyErrorText(e, r))
			} else if st := fieldStr(r, "status"); st != "" && st != "SUCCESS" {
				errFlag = true
				errs = append(errs, agyErrorText(r["error"], r))
			}
			if u := fieldMap(r, "usage"); u != nil {
				resultUsage = &store.UsageRecord{
					InputTokens:     jsonFieldNum(u, "input_tokens"),
					OutputTokens:    jsonFieldNum(u, "output_tokens"),
					CacheReadTokens: jsonFieldNum(u, "cache_read_tokens"),
					DurationMS:      agySecondsToMS(jsonFieldFloat(r, "duration_seconds")),
				}
			}
		}
	})

	if foundResult && !errFlag {
		writeText(opts.RawLog+".answer", strings.TrimRight(response, "\n"))
	}
	parseFail := errFlag || !foundResult
	if parseFail {
		if len(errs) == 0 {
			errs = append(errs, "agy 输出缺少 result 行")
		}
		var sb strings.Builder
		for _, e := range errs {
			sb.WriteString(e)
			sb.WriteByte('\n')
		}
		writeText(opts.RawLog+".err", sb.String())
	}

	var usage *store.UsageRecord
	model := initModel
	if model == "" {
		model, _ = splitModelEffort(opts.Model)
	}
	switch {
	case stepUsageSet:
		stepUsage.Model = model
		usage = &stepUsage
	case opts.Session == "" && resultUsage != nil:
		resultUsage.Model = model
		usage = resultUsage
	}
	return sid, parseFail, usage
}

func agySecondsToMS(sec float64) int64 {
	if sec <= 0 {
		return 0
	}
	return int64(math.Round(sec * 1000))
}

func agyErrorText(v any, fallback map[string]any) string {
	if s, ok := v.(string); ok {
		if strings.TrimSpace(s) != "" {
			return s
		}
	} else if m, ok := v.(map[string]any); ok {
		if msg := fieldStr(m, "message"); msg != "" {
			return msg
		}
		if msg := fieldStr(m, "error"); msg != "" {
			return msg
		}
		return jsonStringify(m)
	} else if pyTruthy(v) {
		return jsonStringify(v)
	}
	if fallback != nil {
		if msg := fieldStr(fallback, "message"); msg != "" {
			return msg
		}
		if msg := fieldStr(fallback, "response"); msg != "" {
			return msg
		}
		return jsonStringify(fallback)
	}
	return ""
}

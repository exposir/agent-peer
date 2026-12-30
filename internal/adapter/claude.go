// [INPUT]: 依赖 internal/store 与同包 adapter.go 通用执行、边车文件及流式日志逐行迭代辅助
// [OUTPUT]: 提供 runClaude 适配器，拼装 claude stream-json 参数、会话续接、只读工具封禁与逐行 token/cost 解析
// [POS]: internal/adapter 的 Claude Code CLI 专用适配实现，由 Dispatch 按 agent=claude 路由调用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package adapter

import (
	"fmt"
	"sort"
	"strconv"
	"strings"

	"github.com/exposir/agent-peer/internal/store"
)

func envHasEnsemblePromptOverride(env []string) bool {
	for _, kv := range env {
		k, v, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}
		if (k == "ENSEMBLE_DELEGATE_MODE" && strings.TrimSpace(v) == "1") ||
			(k == "ENSEMBLE_WORKER_SYSTEM_PROMPT" && strings.TrimSpace(v) != "") {
			return true
		}
	}
	return false
}

func runClaude(opts RunOpts, env []string, model string) (RunResult, error) {
	cleanSidecars(opts)
	args := []string{"-p", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions"}
	if opts.Readonly {
		args = append(args, "--disallowedTools", "Write,Edit,NotebookEdit")
	}
	if sp := strings.TrimSpace(opts.AppendSystemPrompt); sp != "" && !envHasEnsemblePromptOverride(env) {
		args = append(args, "--append-system-prompt", sp)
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

	got, parseFail, usage := parseClaudeOutput(opts)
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
	rr := makeRunResult(opts, session, rc, res.TimedOut)
	rr.Usage = finalizeUsage(usage, opts.Model)
	return rr, nil
}

func parseClaudeOutput(opts RunOpts) (string, bool, *store.UsageRecord) {
	sid, text := "", ""
	var errs []string
	found, errFlag := false, false
	var usage *store.UsageRecord

	forEachLogLine(opts.RawLog, func(line string) {
		s := strings.TrimSpace(line)
		if s == "" {
			return
		}
		var d map[string]any
		if strings.HasPrefix(s, "{") {
			if m, ok := parseJSONMap(s); ok {
				d = m
			}
		}
		if d == nil {
			errs = append(errs, s)
			return
		}
		if fieldStr(d, "type") != "result" {
			return
		}
		found = true
		if u := claudeUsageFromResult(d, opts.Model); u != nil {
			usage = u
		}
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
	})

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
	return sid, parseFail, usage
}

func claudeUsageFromResult(d map[string]any, fallbackModel string) *store.UsageRecord {
	u := fieldMap(d, "usage")
	cost := jsonFieldFloat(d, "total_cost_usd")
	rec := &store.UsageRecord{
		InputTokens:      jsonFieldNum(u, "input_tokens"),
		OutputTokens:     jsonFieldNum(u, "output_tokens"),
		CacheReadTokens:  jsonFieldNum(u, "cache_read_input_tokens"),
		CacheWriteTokens: jsonFieldNum(u, "cache_creation_input_tokens"),
		CostUSD:          cost,
		CostCumulative:   cost > 0,
		DurationMS:       jsonFieldNum(d, "duration_ms"),
	}
	if mu := fieldMap(d, "modelUsage"); len(mu) > 0 {
		keys := make([]string, 0, len(mu))
		for k := range mu {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		rec.Model = keys[0]
	}
	return finalizeUsage(rec, fallbackModel)
}

// ---------- 共享用量解析辅助 ----------

func jsonNum(v any) int64 {
	switch x := v.(type) {
	case float64:
		return int64(x)
	case int:
		return int64(x)
	case int64:
		return x
	case string:
		s := strings.TrimSpace(x)
		if n, err := strconv.ParseInt(s, 10, 64); err == nil {
			return n
		}
		if f, err := strconv.ParseFloat(s, 64); err == nil {
			return int64(f)
		}
	}
	return 0
}

func jsonFloat(v any) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case int:
		return float64(x)
	case int64:
		return float64(x)
	case string:
		if f, err := strconv.ParseFloat(strings.TrimSpace(x), 64); err == nil {
			return f
		}
	}
	return 0
}

func jsonFieldNum(m map[string]any, keys ...string) int64 {
	if m == nil {
		return 0
	}
	for _, k := range keys {
		v, ok := m[k]
		if !ok || v == nil {
			continue
		}
		if n := jsonNum(v); n != 0 {
			return n
		}
	}
	return 0
}

func jsonFieldFloat(m map[string]any, keys ...string) float64 {
	if m == nil {
		return 0
	}
	for _, k := range keys {
		v, ok := m[k]
		if !ok || v == nil {
			continue
		}
		if f := jsonFloat(v); f != 0 {
			return f
		}
	}
	return 0
}

func finalizeUsage(rec *store.UsageRecord, fallbackModel string) *store.UsageRecord {
	if rec == nil || !rec.HasMetrics() {
		return nil
	}
	if rec.Model == "" && fallbackModel != "" {
		if m, _ := splitModelEffort(fallbackModel); m != "" {
			rec.Model = m
		} else {
			rec.Model = fallbackModel
		}
	}
	return rec
}

func addUsageRecord(dst, src *store.UsageRecord) {
	if dst == nil || src == nil {
		return
	}
	dst.InputTokens += src.InputTokens
	dst.OutputTokens += src.OutputTokens
	dst.CacheReadTokens += src.CacheReadTokens
	dst.CacheWriteTokens += src.CacheWriteTokens
	if src.CostCumulative {
		dst.CostCumulative = true
		if src.CostUSD > dst.CostUSD {
			dst.CostUSD = src.CostUSD
		}
	} else {
		dst.CostUSD += src.CostUSD
	}
	dst.DurationMS += src.DurationMS
	if src.Model != "" {
		dst.Model = src.Model
	}
}

// usageFromCompatEvent extracts usage/cost from a generic CLI JSON event whose
// payload carries a usage or tokens object (directly, or under message/part).
func usageFromCompatEvent(d map[string]any) (store.UsageRecord, bool) {
	var objs []map[string]any
	add := func(m map[string]any) {
		if m == nil {
			return
		}
		if u := fieldMap(m, "usage"); u != nil {
			objs = append(objs, u)
		}
		if t := fieldMap(m, "tokens"); t != nil {
			objs = append(objs, t)
		}
	}
	add(d)
	if len(objs) == 0 {
		add(fieldMap(d, "message"))
	}
	if len(objs) == 0 {
		add(fieldMap(d, "part"))
	}
	if len(objs) == 0 {
		return store.UsageRecord{}, false
	}
	var rec store.UsageRecord
	for _, o := range objs {
		rec.InputTokens += jsonFieldNum(o, "input_tokens", "inputTokens", "input")
		rec.OutputTokens += jsonFieldNum(o, "output_tokens", "outputTokens", "output")
		rec.CacheReadTokens += jsonFieldNum(o, "cache_read_input_tokens", "cached_input_tokens", "cache_read_tokens", "cacheRead")
		rec.CacheWriteTokens += jsonFieldNum(o, "cache_write_input_tokens", "cache_creation_input_tokens", "cache_write_tokens", "cacheWrite")
		cost := jsonFieldFloat(o, "cost", "total_cost_usd")
		if cost == 0 {
			if cm := fieldMap(o, "cost"); cm != nil {
				cost = jsonFieldFloat(cm, "total")
			}
		}
		rec.CostUSD += cost
		rec.DurationMS += jsonFieldNum(o, "duration_ms", "durationMs")
	}
	if rec.CostUSD == 0 {
		cost := jsonFieldFloat(d, "cost", "total_cost_usd")
		if cost == 0 {
			if p := fieldMap(d, "part"); p != nil {
				cost = jsonFieldFloat(p, "cost", "total_cost_usd")
			}
		}
		rec.CostUSD = cost
	}
	return rec, rec.HasMetrics()
}

func scanCompatUsage(path string) *store.UsageRecord {
	var acc store.UsageRecord
	forEachLogLine(path, func(line string) {
		s := strings.TrimSpace(line)
		if !strings.HasPrefix(s, "{") {
			return
		}
		d, ok := parseJSONMap(s)
		if !ok {
			return
		}
		rec, ok := usageFromCompatEvent(d)
		if !ok {
			return
		}
		addUsageRecord(&acc, &rec)
	})
	return finalizeUsage(&acc, "")
}

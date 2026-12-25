// [INPUT]: 依赖 internal/proc 限流监控器/有界尾读、internal/store 与同包 adapter.go 执行底座与流式逐行迭代
// [OUTPUT]: 提供 runCodex 适配器，支持 codex exec JSONL 流式解析、配额耗尽自动降级备选模型与会话恢复
// [POS]: internal/adapter 的 OpenAI Codex CLI 专用适配实现，由 Dispatch 按 agent=codex 路由调用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package adapter

import (
	"context"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/exposir/agent-peer/internal/proc"
	"github.com/exposir/agent-peer/internal/store"
)

func runCodex(opts RunOpts, env []string, model string) (RunResult, error) {
	fbRaw := setting(opts, "codex_fallback_model", "PEER_CODEX_FALLBACK_MODEL")

	cands := []string{model}
	if fbRaw != "" {
		for _, item := range strings.Split(fbRaw, ",") {
			item = strings.TrimSpace(item)
			if item == "" {
				continue
			}
			dup := false
			for _, prev := range cands {
				if prev == item {
					dup = true
					break
				}
			}
			if !dup {
				cands = append(cands, item)
			}
		}
	}

	curMsg := opts.Prompt
	curSid := opts.Session
	qcount := 0
	lastIdx := len(cands) - 1
	var lastRes RunResult
	var lastErr error
	var accUsage store.UsageRecord
	accUsageSet := false

	for idx, cur := range cands {
		abortSec := 0
		if idx < lastIdx {
			abortSec = fallbackAbortSec(opts)
		}
		lastRes, curSid, lastErr = codexRunOnce(opts, env, curSid, curMsg, cur, abortSec)
		if lastRes.Usage != nil {
			addUsageRecord(&accUsage, lastRes.Usage)
			accUsageSet = true
		}
		if idx >= lastIdx {
			break
		}
		ansInfo, statErr := os.Stat(opts.RawLog + ".answer")
		ansEmpty := statErr != nil || ansInfo.Size() == 0
		if (lastRes.ExitCode != 0 || ansEmpty) && proc.QuotaLine(opts.RawLog, curMsg) != "" {
			qcount++
			qbak := opts.RawLog + ".quota"
			if qcount > 1 {
				qbak = fmt.Sprintf("%s.quota.%d", opts.RawLog, qcount)
			}
			if src, err := os.Open(opts.RawLog); err == nil {
				if dst, derr := os.OpenFile(qbak, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644); derr == nil {
					_, _ = io.Copy(dst, src)
					_ = dst.Close()
				}
				_ = src.Close()
			}
			_ = os.Remove(opts.RawLog + ".err")
			next := cands[idx+1]
			role := "主模型"
			if idx > 0 {
				role = "兜底模型"
			}
			curLabel := cur
			if curLabel == "" {
				curLabel = "默认"
			}
			if curSid != "" {
				fmt.Fprintf(stderrOf(opts), "[peer] codex %s（%s）额度不足，自动切换兜底模型 %s 接续会话 %s\n", role, curLabel, next, curSid)
				curMsg = "上一模型在执行过程中因额度不足中断。请基于本会话上下文先检查当前工作目录是否已有部分改动，然后继续完成用户的上一条任务（不要重复做已完成的部分）：\n\n" + opts.Prompt
			} else {
				fmt.Fprintf(stderrOf(opts), "[peer] codex %s（%s）额度不足，自动切换兜底模型 %s 重新执行\n", role, curLabel, next)
				curMsg = opts.Prompt
			}
			continue
		}
		break
	}
	if accUsageSet {
		merged := accUsage
		lastRes.Usage = finalizeUsage(&merged, "")
	}
	return lastRes, lastErr
}

func codexRunOnce(opts RunOpts, env []string, session, msg, spec string, abortSec int) (RunResult, string, error) {
	cleanSidecars(opts)
	base := []string{"--json", "--skip-git-repo-check"}
	if opts.Readonly {
		base = append(base, "-s", "read-only", "-c", `approval_policy="never"`, "-c", `sandbox_permissions=["disk-full-read-access","network-full-access"]`)
	} else {
		base = append(base, "--dangerously-bypass-approvals-and-sandbox")
	}
	if spec != "" {
		m, eff := splitModelEffort(spec)
		if eff != "" {
			base = append([]string{"-c", fmt.Sprintf(`model_reasoning_effort="%s"`, eff)}, base...)
		}
		if m != "" {
			base = append([]string{"-m", m}, base...)
		}
	}

	var args []string
	if session == "" {
		args = append([]string{"exec"}, base...)
		if strings.HasPrefix(msg, "-") {
			args = append(args, "--")
		}
		args = append(args, msg)
	} else {
		args = append([]string{"exec", "resume"}, base...)
		if strings.HasPrefix(msg, "-") {
			args = append(args, "--")
		}
		args = append(args, session, msg)
	}

	var watcher func(context.Context, func())
	if abortSec > 0 {
		rawPath := opts.RawLog
		promptCopy := msg
		limit := time.Duration(abortSec) * time.Second
		watcher = func(ctx context.Context, killFn func()) {
			ticker := time.NewTicker(500 * time.Millisecond)
			defer ticker.Stop()
			var firstSeen time.Time
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					if proc.QuotaLine(rawPath, promptCopy) != "" {
						if firstSeen.IsZero() {
							firstSeen = time.Now()
						} else if time.Since(firstSeen) >= limit {
							killFn()
							return
						}
					}
				}
			}
		}
	}

	res, err := runCommand(opts, env, "codex", args, watcher)
	if err != nil {
		return makeRunResult(opts, session, res.ExitCode, res.TimedOut), session, err
	}
	rc := res.ExitCode

	got, parseErr, usage := parseCodexOutput(opts)
	if parseErr && rc == 0 {
		rc = 1
	}
	if session != "" && got != "" && got != session {
		appendText(proc.DiagFile(opts.RawLog), fmt.Sprintf("peer: codex 没有接上会话 %s（返回的是 %s），话题会话号保持不变\n", session, got))
		if rc == 0 {
			rc = 1
		}
	}
	outSid := session
	if outSid == "" && got != "" {
		outSid = got
	}
	rr := makeRunResult(opts, outSid, rc, res.TimedOut)
	rr.Usage = finalizeUsage(usage, spec)
	return rr, outSid, nil
}

func parseCodexOutput(opts RunOpts) (string, bool, *store.UsageRecord) {
	sid, last := "", ""
	var errs []string
	errFlag, sawJSON := false, false
	var usage store.UsageRecord
	usageSet := false

	forEachLogLine(opts.RawLog, func(line string) {
		s := strings.TrimSpace(line)
		if !strings.HasPrefix(s, "{") {
			return
		}
		d, ok := parseJSONMap(s)
		if !ok {
			return
		}
		sawJSON = true
		t := fieldStr(d, "type")
		switch t {
		case "thread.started":
			if tid := fieldStr(d, "thread_id"); tid != "" {
				sid = tid
			}
		case "error", "turn.failed":
			errFlag = true
			msg := fieldStr(d, "message")
			if msg == "" {
				if e := fieldMap(d, "error"); e != nil {
					msg = fieldStr(e, "message")
				}
			}
			if msg == "" {
				msg = jsonStringify(d)
			}
			errs = append(errs, msg)
		case "turn.completed":
			errFlag = false
			errs = errs[:0]
			if u := fieldMap(d, "usage"); u != nil {
				rec := store.UsageRecord{
					InputTokens:      jsonFieldNum(u, "input_tokens"),
					OutputTokens:     jsonFieldNum(u, "output_tokens"),
					CacheReadTokens:  jsonFieldNum(u, "cached_input_tokens", "cache_read_input_tokens"),
					CacheWriteTokens: jsonFieldNum(u, "cache_write_input_tokens", "cache_creation_input_tokens"),
					CostUSD:          jsonFieldFloat(u, "cost", "total_cost_usd"),
				}
				if rec.HasMetrics() {
					addUsageRecord(&usage, &rec)
					usageSet = true
				}
			}
		}
		if t == "item.completed" {
			item := fieldMap(d, "item")
			if fieldStr(item, "type") == "agent_message" {
				if txt := fieldStr(item, "text"); txt != "" {
					last = txt
				}
			}
		}
	})

	writeText(opts.RawLog+".answer", last)
	if sawJSON {
		var sb strings.Builder
		for _, e := range errs {
			sb.WriteString(e)
			sb.WriteByte('\n')
		}
		writeText(opts.RawLog+".err", sb.String())
	}
	if !usageSet {
		return sid, errFlag, nil
	}
	return sid, errFlag, finalizeUsage(&usage, "")
}

package cmd

import (
	"bufio"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/exposir/agent-peer/internal/store"
)

func readUsageLines(t *testing.T, dir string) []store.UsageRecord {
	t.Helper()
	f, err := os.Open(filepath.Join(dir, "usage.jsonl"))
	if err != nil {
		t.Fatalf("open usage.jsonl: %v", err)
	}
	defer f.Close()
	var out []store.UsageRecord
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var rec store.UsageRecord
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			t.Fatalf("bad usage line %q: %v", line, err)
		}
		out = append(out, rec)
	}
	if err := sc.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestAskUsageTelemetryAndStatus(t *testing.T) {
	e := newCoreTestEnv(t)
	claudeScript := `#!/bin/sh
echo "claude $*" >> "$CALLS"
msg="${@: -1}"; sid=""; prev=""
for a in "$@"; do
  [ "$prev" = "--resume" ] && sid="$a"
  prev="$a"
done
cost="0.0123"
if [ -n "$sid" ]; then
  cost="0.0246"
else
  sid="claude-usage-1"
fi
printf '{"type":"result","session_id":"%s","is_error":false,"result":"claude 回答：%s","total_cost_usd":%s,"duration_ms":800,"usage":{"input_tokens":100,"output_tokens":50,"cache_read_input_tokens":20,"cache_creation_input_tokens":10},"modelUsage":{"claude-sonnet-4-5":{"inputTokens":100}}}\n' "$sid" "$msg" "$cost"
`
	if err := os.WriteFile(filepath.Join(e.bin, "claude"), []byte(claudeScript), 0o755); err != nil {
		t.Fatal(err)
	}

	rc, out, errS := e.run([]string{"new", "claude", "--scope", "S"}, "第一问")
	if rc != 0 || strings.TrimSpace(out) != "claude 回答：第一问" {
		t.Fatalf("new failed rc=%d out=%q err=%q", rc, out, errS)
	}
	topic := coreReadTrimNL(filepath.Join(e.home, "current", "S", "claude"))
	if topic == "" {
		t.Fatal("current/S/claude not written")
	}
	dir := e.topicDir(topic)

	lines := readUsageLines(t, dir)
	if len(lines) != 1 {
		t.Fatalf("usage.jsonl lines = %d, want 1", len(lines))
	}
	rec := lines[0]
	if rec.Turn != 1 || rec.Agent != "claude" || rec.Model != "claude-sonnet-4-5" {
		t.Fatalf("usage record metadata = %+v", rec)
	}
	if rec.InputTokens != 100 || rec.OutputTokens != 50 || rec.CacheReadTokens != 20 || rec.CacheWriteTokens != 10 {
		t.Fatalf("usage record tokens = %+v", rec)
	}
	if rec.CostUSD != 0.0123 || rec.DurationMS != 800 || rec.Time == "" {
		t.Fatalf("usage record cost/time = %+v", rec)
	}
	st := coreReadState(t, dir)
	if st.Usage == nil || st.Usage.Turns != 1 || st.Usage.InputTokens != 100 || st.Usage.OutputTokens != 50 {
		t.Fatalf("state.json usage = %+v", st.Usage)
	}

	// 第二轮累计
	rc, _, errS = e.run([]string{"say", "claude", "--scope", "S"}, "第二问")
	if rc != 0 {
		t.Fatalf("say failed rc=%d err=%q", rc, errS)
	}
	lines = readUsageLines(t, dir)
	if len(lines) != 2 || lines[1].Turn != 2 || lines[1].InputTokens != 100 {
		t.Fatalf("turn 2 usage record = %+v", lines)
	}
	st = coreReadState(t, dir)
	if st.Usage == nil || st.Usage.Turns != 2 || st.Usage.InputTokens != 200 || st.Usage.OutputTokens != 100 ||
		st.Usage.CacheReadTokens != 40 || st.Usage.CacheWriteTokens != 20 {
		t.Fatalf("state.json cumulative usage = %+v", st.Usage)
	}

	// status --project --json：topic 与汇总都带 usage，既有字段保留
	rc, jsonOut, errS := e.run([]string{"status", "--project", e.work, "--json"}, "")
	if rc != 0 {
		t.Fatalf("status --project --json rc=%d err=%q", rc, errS)
	}
	var payload struct {
		Project string `json:"project"`
		Topics  []struct {
			Topic string              `json:"topic"`
			Agent string              `json:"agent"`
			Usage *store.UsageSummary `json:"usage"`
		} `json:"topics"`
		Usage *store.UsageSummary `json:"usage"`
	}
	if err := json.Unmarshal([]byte(jsonOut), &payload); err != nil {
		t.Fatalf("status json parse: %v\n%s", err, jsonOut)
	}
	if payload.Project == "" || len(payload.Topics) != 1 {
		t.Fatalf("status payload = %+v", payload)
	}
	tp := payload.Topics[0]
	if tp.Topic != topic || tp.Agent != "claude" {
		t.Fatalf("status topic entry = %+v", tp)
	}
	if tp.Usage == nil || tp.Usage.Turns != 2 || tp.Usage.InputTokens != 200 || tp.Usage.OutputTokens != 100 {
		t.Fatalf("status topic usage = %+v", tp.Usage)
	}
	if payload.Usage == nil || payload.Usage.Turns != 2 || payload.Usage.InputTokens != 200 || payload.Usage.CostUSD != 0.0246 {
		t.Fatalf("status total usage = %+v", payload.Usage)
	}

	// 人类可读输出：话题行尾带紧凑用量
	rc, humanOut, errS := e.run([]string{"status", "--project", e.work}, "")
	if rc != 0 {
		t.Fatalf("status --project rc=%d err=%q", rc, errS)
	}
	wantCompact := "用量=in=200 out=100 cache=40 cost=$0.0246"
	if !strings.Contains(humanOut, wantCompact) {
		t.Fatalf("status --project missing %q in:\n%s", wantCompact, humanOut)
	}
	rc, scopeOut, errS := e.run([]string{"status", "--scope", "S"}, "")
	if rc != 0 {
		t.Fatalf("status --scope rc=%d err=%q", rc, errS)
	}
	if !strings.Contains(scopeOut, wantCompact) {
		t.Fatalf("status --scope missing %q in:\n%s", wantCompact, scopeOut)
	}
}

func TestStatusWithoutUsageUnchanged(t *testing.T) {
	e := newCoreTestEnv(t)

	rc, _, errS := e.run([]string{"new", "qoder", "--scope", "S2"}, "无用量问题")
	if rc != 0 {
		t.Fatalf("new qoder failed rc=%d err=%q", rc, errS)
	}
	topic := coreReadTrimNL(filepath.Join(e.home, "current", "S2", "qoder"))
	if topic == "" {
		t.Fatal("current/S2/qoder not written")
	}
	dir := e.topicDir(topic)
	if _, err := os.Stat(filepath.Join(dir, "usage.jsonl")); !os.IsNotExist(err) {
		t.Fatalf("usage.jsonl should not exist without usage, err=%v", err)
	}
	if st := coreReadState(t, dir); st.Usage != nil {
		t.Fatalf("state.json should omit usage, got %+v", st.Usage)
	}

	rc, humanOut, errS := e.run([]string{"status", "--scope", "S2"}, "")
	if rc != 0 {
		t.Fatalf("status --scope rc=%d err=%q", rc, errS)
	}
	if strings.Contains(humanOut, "用量=") {
		t.Fatalf("status output should not mention usage when absent:\n%s", humanOut)
	}
	rc, projOut, errS := e.run([]string{"status", "--project", e.work}, "")
	if rc != 0 {
		t.Fatalf("status --project rc=%d err=%q", rc, errS)
	}
	if strings.Contains(projOut, "用量=") {
		t.Fatalf("status --project output should not mention usage when absent:\n%s", projOut)
	}
	rc, jsonOut, errS := e.run([]string{"status", "--project", e.work, "--json"}, "")
	if rc != 0 {
		t.Fatalf("status --project --json rc=%d err=%q", rc, errS)
	}
	if strings.Contains(jsonOut, `"usage"`) {
		t.Fatalf("json output should omit usage when absent:\n%s", jsonOut)
	}
}

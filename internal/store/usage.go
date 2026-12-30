// [INPUT]: 依赖 encoding/json、bufio 与 path/filepath
// [OUTPUT]: 提供 UsageRecord、UsageSummary、AppendUsage 与 SummarizeUsage 多轮次 token/费用累加器
// [POS]: internal/store 的会话成本与 Token 计量持久化层，写入 usage.jsonl 并汇总至 state.json
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package store

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// UsageRecord is one per-turn JSONL entry in ~/.peer/topics/<topic>/usage.jsonl.
type UsageRecord struct {
	Turn             int     `json:"turn"`
	Time             string  `json:"time"`
	Agent            string  `json:"agent"`
	Model            string  `json:"model,omitempty"`
	InputTokens      int64   `json:"input_tokens"`
	OutputTokens     int64   `json:"output_tokens"`
	CacheReadTokens  int64   `json:"cache_read_tokens,omitempty"`
	CacheWriteTokens int64   `json:"cache_write_tokens,omitempty"`
	CostUSD          float64 `json:"cost_usd,omitempty"`
	CostCumulative   bool    `json:"cost_cumulative,omitempty"`
	DurationMS       int64   `json:"duration_ms,omitempty"`
}

// UsageSummary is the cumulative usage rollup stored in state.json (omitempty when zero).
type UsageSummary struct {
	Turns            int     `json:"turns"`
	InputTokens      int64   `json:"input_tokens"`
	OutputTokens     int64   `json:"output_tokens"`
	CacheReadTokens  int64   `json:"cache_read_tokens,omitempty"`
	CacheWriteTokens int64   `json:"cache_write_tokens,omitempty"`
	CostUSD          float64 `json:"cost_usd,omitempty"`
	CostCumulative   bool    `json:"cost_cumulative,omitempty"`
	DurationMS       int64   `json:"duration_ms,omitempty"`
}

// HasMetrics reports whether rec carries any non-zero usage or cost data.
func (r *UsageRecord) HasMetrics() bool {
	if r == nil {
		return false
	}
	return r.InputTokens > 0 || r.OutputTokens > 0 || r.CacheReadTokens > 0 ||
		r.CacheWriteTokens > 0 || r.CostUSD > 0 || r.DurationMS > 0
}

// AppendUsage appends one turn usage record to $dir/usage.jsonl and returns the updated summary.
func AppendUsage(dir string, rec UsageRecord) (*UsageSummary, error) {
	if !rec.HasMetrics() {
		return ReadUsageSummary(dir), nil
	}
	if rec.Time == "" {
		rec.Time = NowISO()
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	b, err := json.Marshal(rec)
	if err != nil {
		return nil, err
	}
	f, err := os.OpenFile(filepath.Join(dir, "usage.jsonl"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return nil, err
	}
	_, werr := f.Write(append(b, '\n'))
	cerr := f.Close()
	if werr != nil {
		return nil, werr
	}
	if cerr != nil {
		return nil, cerr
	}
	return ReadUsageSummary(dir), nil
}

// ReadUsageSummary aggregates $dir/usage.jsonl. Returns nil if no usage records exist.
func ReadUsageSummary(dir string) *UsageSummary {
	f, err := os.Open(filepath.Join(dir, "usage.jsonl"))
	if err != nil {
		return nil
	}
	defer f.Close()
	var sum UsageSummary
	var prevCumCost float64
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 16*1024), 1024*1024)
	for sc.Scan() {
		ln := strings.TrimSpace(sc.Text())
		if ln == "" {
			continue
		}
		var rec UsageRecord
		if err := json.Unmarshal([]byte(ln), &rec); err != nil {
			continue
		}
		sum.Turns++
		sum.InputTokens += rec.InputTokens
		sum.OutputTokens += rec.OutputTokens
		sum.CacheReadTokens += rec.CacheReadTokens
		sum.CacheWriteTokens += rec.CacheWriteTokens
		if rec.CostCumulative {
			if rec.CostUSD >= prevCumCost {
				sum.CostUSD += rec.CostUSD - prevCumCost
			} else {
				// Underlying session reset its cumulative counter.
				sum.CostUSD += rec.CostUSD
			}
			prevCumCost = rec.CostUSD
		} else {
			sum.CostUSD += rec.CostUSD
		}
		sum.DurationMS += rec.DurationMS
	}
	if sum.Turns == 0 {
		return nil
	}
	return &sum
}

// FormatUsageCompact formats a UsageSummary into a concise single-line metric string.
func FormatUsageCompact(u *UsageSummary) string {
	if u == nil || u.Turns == 0 {
		return ""
	}
	parts := []string{
		fmt.Sprintf("in=%d", u.InputTokens),
		fmt.Sprintf("out=%d", u.OutputTokens),
	}
	if u.CacheReadTokens > 0 {
		parts = append(parts, fmt.Sprintf("cache=%d", u.CacheReadTokens))
	}
	if u.CostUSD > 0 {
		parts = append(parts, fmt.Sprintf("cost=$%.4f", u.CostUSD))
	}
	return strings.Join(parts, " ")
}

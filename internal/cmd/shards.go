// [INPUT]: 依赖标准库 fmt、strconv、strings、unicode 与同包 discuss_graph.go 的节点头解析器
// [OUTPUT]: 提供 mvShard、mvExpandShards 同构分片模板展开器与 mvExpandDiscussEach 声明式图分片及下游 after: 自动扇入展开器
// [POS]: internal/cmd 的同构分片模板展开层，供 spawn.go 与 discuss.go 复用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package cmd

import (
	"fmt"
	"strconv"
	"strings"
	"unicode"
)

const (
	mvMinShards = 2
	mvMaxShards = 100
)

type mvShard struct {
	Item   string
	Tag    string
	Prompt string
}

func mvSplitShardItems(raw string) []string {
	var out []string
	cur := strings.Builder{}
	flush := func() {
		if s := strings.TrimSpace(cur.String()); s != "" {
			out = append(out, s)
		}
		cur.Reset()
	}
	for _, r := range raw {
		if r == ',' || r == '\n' || r == '\r' || r == ';' {
			flush()
			continue
		}
		cur.WriteRune(r)
	}
	flush()
	return out
}

func mvSlugifyShard(item string, idx int) string {
	var sb strings.Builder
	prevDash := false
	for _, r := range strings.ToLower(strings.TrimSpace(item)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			sb.WriteRune(r)
			prevDash = false
		} else if unicode.IsLetter(r) || unicode.IsDigit(r) {
			if !prevDash && sb.Len() > 0 {
				sb.WriteByte('-')
				prevDash = true
			}
		} else if !prevDash && sb.Len() > 0 {
			sb.WriteByte('-')
			prevDash = true
		}
		if sb.Len() >= 24 {
			break
		}
	}
	slug := strings.Trim(sb.String(), "-")
	if slug == "" {
		return fmt.Sprintf("item-%d", idx)
	}
	return slug
}

// mvExpandShards expands a {{item}} template over comma/newline-separated items
// with deduplicated tags and duplicate-prompt rejection.
func mvExpandShards(template, baseTag, eachRaw string) ([]mvShard, error) {
	items := mvSplitShardItems(eachRaw)
	if len(items) < mvMinShards {
		return nil, fmt.Errorf("--each 至少需要 %d 个非空分片项（当前 %d 个）", mvMinShards, len(items))
	}
	if len(items) > mvMaxShards {
		return nil, fmt.Errorf("--each 最多支持 %d 个分片项（当前 %d 个）", mvMaxShards, len(items))
	}
	if !strings.Contains(template, "{{item}}") {
		return nil, fmt.Errorf("--each 模板必须包含 {{item}} 占位符以确保每路目标独立")
	}

	totalStr := strconv.Itoa(len(items))
	seenPrompts := make(map[string]string, len(items))
	usedTags := make(map[string]bool, len(items))
	trimmedBase := strings.TrimSpace(baseTag)
	out := make([]mvShard, 0, len(items))

	for i, item := range items {
		idx := i + 1
		idxStr := strconv.Itoa(idx)
		prompt := strings.ReplaceAll(template, "{{item}}", item)
		prompt = strings.ReplaceAll(prompt, "{{index}}", idxStr)
		prompt = strings.ReplaceAll(prompt, "{{total}}", totalStr)
		prompt = strings.TrimSpace(prompt)
		if prompt == "" {
			return nil, fmt.Errorf("--each 第 %d 个分片展开结果为空", idx)
		}
		if prev, dup := seenPrompts[prompt]; dup {
			return nil, fmt.Errorf("--each 分片 %q 与 %q 展开后的任务内容重复", prev, item)
		}
		seenPrompts[prompt] = item

		slug := mvSlugifyShard(item, idx)
		tag := slug
		if trimmedBase != "" {
			tag = trimmedBase + "-" + slug
		}
		baseCand := mvSafeTag(tag, fmt.Sprintf("s%d", idx))
		tag = baseCand
		for suffix := idx; usedTags[strings.ToLower(tag)]; suffix++ {
			tag = fmt.Sprintf("%s-%d", baseCand, suffix)
		}
		usedTags[strings.ToLower(tag)] = true

		out = append(out, mvShard{
			Item:   item,
			Tag:    tag,
			Prompt: prompt,
		})
	}
	return out, nil
}

func mvFormatSectionHeader(tag, bracket string) string {
	prefix := "@"
	if tag != "" && tag[0] >= 'A' && tag[0] <= 'Z' {
		prefix = "@@"
	}
	if bracket != "" {
		return prefix + tag + " [" + bracket + "]"
	}
	return prefix + tag
}

// mvExpandSpawnEach renders --each shards as standard @tag blocks consumable by mvParseSpawnInput.
func mvExpandSpawnEach(raw, baseTag, eachRaw string) (string, error) {
	lines := mvSplitLines(raw)
	hasBlocks := false
	for _, ln := range lines {
		if _, _, ok := mvParseHeader(ln); ok {
			hasBlocks = true
			break
		}
	}
	if !hasBlocks {
		shards, err := mvExpandShards(strings.TrimSpace(raw), baseTag, eachRaw)
		if err != nil {
			return "", err
		}
		var sb strings.Builder
		for _, sh := range shards {
			fmt.Fprintf(&sb, "%s\n%s\n\n", mvFormatSectionHeader(sh.Tag, ""), sh.Prompt)
		}
		return sb.String(), nil
	}
	return mvExpandStructuredEach(raw, eachRaw, false)
}

// mvExpandDiscussEach expands any @block containing {{item}} into sibling shard nodes
// and rewrites downstream after:<block> dependencies to fan-in on all expanded shard tags.
func mvExpandDiscussEach(raw, eachRaw string) (string, error) {
	lines := mvSplitLines(raw)
	hasBlocks := false
	for _, ln := range lines {
		if _, ok, err := mvParseDiscussHeader(ln); ok || err != nil {
			if err != nil {
				return "", err
			}
			hasBlocks = true
			break
		}
	}
	if !hasBlocks {
		shards, err := mvExpandShards(strings.TrimSpace(raw), "", eachRaw)
		if err != nil {
			return "", err
		}
		var sb strings.Builder
		for _, sh := range shards {
			fmt.Fprintf(&sb, "@%s\n%s\n\n", sh.Tag, sh.Prompt)
		}
		return sb.String(), nil
	}
	return mvExpandStructuredEach(raw, eachRaw, true)
}

type mvRawSection struct {
	headerLine string
	tag        string
	bracket    string
	body       string
}

func mvExpandStructuredEach(raw, eachRaw string, rewriteAfter bool) (string, error) {
	lines := mvSplitLines(raw)
	var preLines []string
	var sections []mvRawSection
	inSec := false
	var cur mvRawSection
	var curBody []string

	flush := func() {
		if !inSec {
			return
		}
		cur.body = strings.TrimSpace(strings.Join(curBody, "\n"))
		sections = append(sections, cur)
		cur = mvRawSection{}
		curBody = nil
		inSec = false
	}

	for _, line := range lines {
		m := mvDiscussHeaderRe.FindStringSubmatch(line)
		if m != nil {
			flush()
			rawTag := m[1]
			tag := strings.TrimPrefix(rawTag, "@@")
			if tag == rawTag {
				tag = strings.TrimPrefix(rawTag, "@")
			}
			cur = mvRawSection{
				headerLine: strings.TrimSpace(line),
				tag:        tag,
				bracket:    strings.TrimSpace(m[2]),
			}
			inSec = true
			continue
		}
		if !inSec {
			preLines = append(preLines, line)
		} else {
			curBody = append(curBody, line)
		}
	}
	flush()

	expandedByTag := make(map[string][]string)
	var expanded []mvRawSection
	expandedCount := 0
	for _, sec := range sections {
		if strings.EqualFold(sec.tag, "preamble") || !strings.Contains(sec.body, "{{item}}") {
			expanded = append(expanded, sec)
			continue
		}
		shards, err := mvExpandShards(sec.body, sec.tag, eachRaw)
		if err != nil {
			return "", err
		}
		expandedCount++
		tags := make([]string, 0, len(shards))
		for _, sh := range shards {
			tags = append(tags, sh.Tag)
			expanded = append(expanded, mvRawSection{
				headerLine: mvFormatSectionHeader(sh.Tag, sec.bracket),
				tag:        sh.Tag,
				bracket:    sec.bracket,
				body:       sh.Prompt,
			})
		}
		expandedByTag[strings.ToLower(sec.tag)] = tags
	}
	if expandedCount == 0 {
		return "", fmt.Errorf("--each 输入中没有任何 @节点 包含 {{item}} 占位符")
	}

	var out strings.Builder
	if pre := strings.TrimSpace(strings.Join(preLines, "\n")); pre != "" {
		out.WriteString(pre)
		out.WriteString("\n\n")
	}
	for _, sec := range expanded {
		hdr := sec.headerLine
		if rewriteAfter && sec.bracket != "" && len(expandedByTag) > 0 {
			if rewritten, ok := mvRewriteAfterBracket(sec.bracket, expandedByTag); ok {
				hdr = mvFormatSectionHeader(sec.tag, rewritten)
			}
		}
		out.WriteString(hdr)
		out.WriteByte('\n')
		out.WriteString(sec.body)
		out.WriteString("\n\n")
	}
	return out.String(), nil
}

func mvRewriteAfterBracket(bracket string, expandedByTag map[string][]string) (string, bool) {
	tokens, err := mvSplitBracketTokens(bracket)
	if err != nil {
		return bracket, false
	}
	changed := false
	inAfter := false
	var rebuilt []string
	for _, tok := range tokens {
		if k, v, ok := strings.Cut(tok, ":"); ok {
			key := strings.ToLower(strings.TrimSpace(k))
			if key == "after" || key == "depends" || key == "depends_on" {
				inAfter = true
				deps := mvParseAfterList(v)
				var newDeps []string
				for _, d := range deps {
					if repl, hit := expandedByTag[strings.ToLower(d)]; hit {
						newDeps = append(newDeps, repl...)
						changed = true
					} else {
						newDeps = append(newDeps, d)
					}
				}
				rebuilt = append(rebuilt, key+":"+strings.Join(newDeps, "+"))
				continue
			}
			inAfter = false
			rebuilt = append(rebuilt, tok)
			continue
		}
		low := strings.ToLower(tok)
		if low == "readonly" || low == "ro" || low == "worktree" || low == "wt" || low == "shared" {
			inAfter = false
			rebuilt = append(rebuilt, tok)
			continue
		}
		if inAfter {
			deps := mvParseAfterList(tok)
			var newDeps []string
			for _, d := range deps {
				if repl, hit := expandedByTag[strings.ToLower(d)]; hit {
					newDeps = append(newDeps, repl...)
					changed = true
				} else {
					newDeps = append(newDeps, d)
				}
			}
			rebuilt = append(rebuilt, strings.Join(newDeps, "+"))
			continue
		}
		rebuilt = append(rebuilt, tok)
	}
	if !changed {
		return bracket, false
	}
	return strings.Join(rebuilt, ", "), true
}

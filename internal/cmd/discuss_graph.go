// [INPUT]: 依赖 internal/board、internal/gitwt、internal/store、pkg/peercore/orchestrator、pkg/peercore/safety 与同包 discuss.go 类型定义
// [OUTPUT]: 提供声明式 DAG 节点头解析器（mvParseDiscussInput）、图校验与稳定 Kahn 拓扑排序器（mvValidateAndOrderGraph）、任务播种器（mvSeedDiscussTasks/mvSeedWaveTasks）与上游依赖产物投影器（mvBuildUpstreamContext）
// [POS]: internal/cmd 的声明式多节点 DAG 图编译与上下文交接层，连接 discuss.go 入口与 discuss_async.go 事件驱动执行器
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package cmd

import (
	"fmt"
	"github.com/exposir/agent-peer/internal/board"
	"github.com/exposir/agent-peer/internal/gitwt"
	"github.com/exposir/agent-peer/internal/store"
	"github.com/exposir/agent-peer/pkg/peercore/orchestrator"
	"github.com/exposir/agent-peer/pkg/peercore/safety"
	"regexp"
	"strings"
)

var mvDiscussHeaderRe = regexp.MustCompile(`^(@@[A-Za-z0-9_-]+|@[a-z0-9][a-z0-9_-]*)(?:[ \t]+\[(.+)\])?[ \t]*$`)

// mvSplitBracketTokens splits bracket attribute content on top-level commas,
// semicolons, or middle-dots while preserving quoted strings (e.g. verify:"a, b").
func mvSplitBracketTokens(raw string) ([]string, error) {
	var tokens []string
	var cur strings.Builder
	var quote rune
	escaped := false
	flush := func() {
		if s := strings.TrimSpace(cur.String()); s != "" {
			tokens = append(tokens, s)
		}
		cur.Reset()
	}
	for _, r := range raw {
		if escaped {
			cur.WriteRune(r)
			escaped = false
			continue
		}
		if quote != 0 {
			if r == '\\' && quote == '"' {
				escaped = true
				continue
			}
			if r == quote {
				quote = 0
				cur.WriteRune(r)
				continue
			}
			cur.WriteRune(r)
			continue
		}
		switch r {
		case '"', '\'':
			quote = r
			cur.WriteRune(r)
		case ',', ';', '·':
			flush()
		default:
			cur.WriteRune(r)
		}
	}
	if quote != 0 {
		return nil, fmt.Errorf("节点属性引号未闭合：%s", raw)
	}
	flush()
	return tokens, nil
}

func mvUnquoteAttr(s string) string {
	s = strings.TrimSpace(s)
	if len(s) >= 2 && ((s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'')) {
		return s[1 : len(s)-1]
	}
	return s
}

func mvParseAfterList(raw string) []string {
	s := mvUnquoteAttr(raw)
	s = strings.ReplaceAll(s, "+", ",")
	var out []string
	for _, part := range strings.Split(s, ",") {
		p := strings.TrimSpace(part)
		p = strings.TrimPrefix(p, "@@")
		p = strings.TrimPrefix(p, "@")
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}

func mvParseDiscussHeader(line string) (mvRoleSpec, bool, error) {
	m := mvDiscussHeaderRe.FindStringSubmatch(line)
	if m == nil {
		return mvRoleSpec{}, false, nil
	}
	rawTag := m[1]
	tag := strings.TrimPrefix(rawTag, "@@")
	if tag == rawTag {
		tag = strings.TrimPrefix(rawTag, "@")
	}
	spec := mvRoleSpec{tag: tag}
	bracket := strings.TrimSpace(m[2])
	if bracket == "" {
		return spec, true, nil
	}
	tokens, err := mvSplitBracketTokens(bracket)
	if err != nil {
		return mvRoleSpec{}, true, err
	}
	inAfter := false
	for _, tok := range tokens {
		low := strings.ToLower(tok)
		switch low {
		case "readonly", "ro":
			spec.sandbox = "readonly"
			inAfter = false
			continue
		case "worktree", "wt":
			spec.sandbox = "worktree"
			inAfter = false
			continue
		case "shared":
			spec.sandbox = "shared"
			inAfter = false
			continue
		}
		if k, v, ok := strings.Cut(tok, ":"); ok {
			key := strings.ToLower(strings.TrimSpace(k))
			val := strings.TrimSpace(v)
			inAfter = false
			switch key {
			case "after", "depends", "depends_on":
				deps := mvParseAfterList(val)
				if len(deps) == 0 {
					return mvRoleSpec{}, true, fmt.Errorf("节点 @%s 的 after 依赖为空", tag)
				}
				spec.afterTags = append(spec.afterTags, deps...)
				inAfter = true
			case "verify", "verify_cmd":
				spec.verifyCmd = mvUnquoteAttr(val)
				if spec.verifyCmd == "" {
					return mvRoleSpec{}, true, fmt.Errorf("节点 @%s 的 verify 命令为空", tag)
				}
			case "model":
				spec.model = mvUnquoteAttr(val)
			case "mode", "sandbox":
				sb := strings.ToLower(mvUnquoteAttr(val))
				if sb == "ro" {
					sb = "readonly"
				} else if sb == "wt" {
					sb = "worktree"
				}
				if sb != "readonly" && sb != "worktree" && sb != "shared" {
					return mvRoleSpec{}, true, fmt.Errorf("节点 @%s 的沙盒模式无效：%s（仅支持 readonly/worktree/shared）", tag, val)
				}
				spec.sandbox = sb
			default:
				if normAg, nerr := store.NormalizeAgent(key); nerr == nil {
					spec.pinAg = normAg
					spec.model = mvUnquoteAttr(val)
				} else {
					return mvRoleSpec{}, true, fmt.Errorf("节点 @%s 未知属性：%s", tag, tok)
				}
			}
			continue
		}
		if normAg, nerr := store.NormalizeAgent(low); nerr == nil && !inAfter {
			spec.pinAg = normAg
			continue
		}
		if inAfter {
			spec.afterTags = append(spec.afterTags, mvParseAfterList(tok)...)
			continue
		}
		return mvRoleSpec{}, true, fmt.Errorf("节点 @%s 无法识别的属性：%s", tag, tok)
	}
	return spec, true, nil
}

func mvParseDiscussInput(raw string, wantN int) (string, []mvRoleSpec, bool, error) {
	lines := mvSplitLines(raw)
	hasBlocks := false
	for _, ln := range lines {
		if _, ok, err := mvParseDiscussHeader(ln); ok || err != nil {
			if err != nil {
				return "", nil, false, err
			}
			hasBlocks = true
			break
		}
	}
	var preambleParts []string
	var roles []mvRoleSpec
	if hasBlocks {
		var curSpec mvRoleSpec
		inBlock := false
		var curLines []string
		flush := func() {
			if !inBlock {
				return
			}
			body := strings.TrimSpace(strings.Join(curLines, "\n"))
			if strings.EqualFold(curSpec.tag, "preamble") {
				if body != "" {
					preambleParts = append(preambleParts, body)
				}
			} else if body != "" {
				curSpec.body = body
				roles = append(roles, curSpec)
			}
			curSpec = mvRoleSpec{}
			curLines = nil
			inBlock = false
		}
		for _, line := range lines {
			spec, ok, err := mvParseDiscussHeader(line)
			if err != nil {
				return "", nil, false, err
			}
			if ok {
				flush()
				curSpec = spec
				inBlock = true
				continue
			}
			if !inBlock {
				if strings.TrimSpace(line) != "" {
					preambleParts = append(preambleParts, strings.TrimSpace(line))
				}
			} else {
				curLines = append(curLines, line)
			}
		}
		flush()
		if wantN > 0 {
			if len(roles) > wantN {
				return "", nil, false, fmt.Errorf("discuss 指定了 -n %d，但输入包含 %d 个 @角色块", wantN, len(roles))
			}
			used := make(map[string]bool, len(roles))
			for _, r := range roles {
				used[strings.ToLower(mvSafeTag(r.tag, ""))] = true
			}
			for idx := len(roles) + 1; len(roles) < wantN; idx++ {
				cand := fmt.Sprintf("p%02d", idx)
				if used[cand] {
					continue
				}
				used[cand] = true
				roles = append(roles, mvRoleSpec{
					tag:  cand,
					body: fmt.Sprintf("第 %d/%d 号独立成员。", len(roles)+1, wantN),
				})
			}
		} else if len(roles) == 0 {
			wantN = 6
			for idx := 1; idx <= wantN; idx++ {
				roles = append(roles, mvRoleSpec{
					tag:  fmt.Sprintf("p%02d", idx),
					body: fmt.Sprintf("第 %d/%d 号独立成员。", idx, wantN),
				})
			}
		}
	} else {
		preambleParts = append(preambleParts, strings.TrimSpace(raw))
		total := wantN
		if total <= 0 {
			total = 6
		}
		for idx := 1; idx <= total; idx++ {
			roles = append(roles, mvRoleSpec{
				tag:  fmt.Sprintf("p%02d", idx),
				body: fmt.Sprintf("第 %d/%d 号独立成员。", idx, total),
			})
		}
	}
	if len(roles) < 2 || len(roles) > 100 {
		return "", nil, false, fmt.Errorf("discuss 路数需在 2-100 之间（当前 %d）", len(roles))
	}
	var preParts []string
	for _, p := range preambleParts {
		if p != "" {
			preParts = append(preParts, p)
		}
	}
	preamble := strings.TrimSpace(strings.Join(preParts, "\n\n"))
	hasGraphAttrs := false
	for i := range roles {
		roles[i].safeTag = mvSafeTag(roles[i].tag, fmt.Sprintf("p%02d", i+1))
		if len(roles[i].afterTags) > 0 || roles[i].verifyCmd != "" || roles[i].sandbox != "" || roles[i].model != "" {
			hasGraphAttrs = true
		}
	}
	return preamble, roles, hasGraphAttrs, nil
}

// mvValidateAndOrderGraph checks tag uniqueness, lead rules, dependency existence,
// and acyclicity, returning the lead index (-1 in swarm mode) and stable Kahn topological order.
func mvValidateAndOrderGraph(roles []mvRoleSpec, mode orchestrator.Mode) (int, []int, error) {
	idxByTag := make(map[string]int, len(roles))
	for i, r := range roles {
		key := strings.ToLower(r.safeTag)
		if prev, dup := idxByTag[key]; dup {
			return -1, nil, fmt.Errorf("discuss 存在重复角色标签 @%s（与第 %d 个节点冲突）", r.safeTag, prev+1)
		}
		idxByTag[key] = i
	}
	leadIdx := -1
	if mode == orchestrator.ModeTeam {
		if idx, ok := idxByTag["lead"]; ok {
			leadIdx = idx
		} else if len(roles) > 0 {
			leadIdx = 0
		}
	}
	n := len(roles)
	indeg := make([]int, n)
	adj := make([][]int, n)
	for i, r := range roles {
		if i == leadIdx && len(r.afterTags) > 0 {
			return -1, nil, fmt.Errorf("team 模式下组长 @%s 自动在全员静默后合成，无需声明 after 依赖", r.safeTag)
		}
		seenDep := make(map[int]bool, len(r.afterTags))
		for _, depRaw := range r.afterTags {
			depKey := strings.ToLower(mvSafeTag(depRaw, depRaw))
			depIdx, ok := idxByTag[depKey]
			if !ok {
				return -1, nil, fmt.Errorf("节点 @%s 的 after 依赖目标不存在：@%s", r.safeTag, depRaw)
			}
			if depIdx == i {
				return -1, nil, fmt.Errorf("节点 @%s 不能依赖自身", r.safeTag)
			}
			if depIdx == leadIdx {
				return -1, nil, fmt.Errorf("节点 @%s 不能依赖 team 组长 @%s（组长在全员静默后运行合成）", r.safeTag, roles[leadIdx].safeTag)
			}
			if seenDep[depIdx] {
				continue
			}
			seenDep[depIdx] = true
			adj[depIdx] = append(adj[depIdx], i)
			indeg[i]++
		}
	}
	// Stable Kahn's topological sort (always pick lowest original index among zero-indegree nodes).
	var order []int
	visited := make([]bool, n)
	for len(order) < n {
		picked := -1
		for i := 0; i < n; i++ {
			if !visited[i] && indeg[i] == 0 {
				picked = i
				break
			}
		}
		if picked < 0 {
			var cyc []string
			for i := 0; i < n; i++ {
				if !visited[i] {
					cyc = append(cyc, "@"+roles[i].safeTag)
				}
			}
			return -1, nil, fmt.Errorf("discuss DAG 依赖存在环路：%s", strings.Join(cyc, ", "))
		}
		visited[picked] = true
		order = append(order, picked)
		for _, nxt := range adj[picked] {
			indeg[nxt]--
		}
	}
	return leadIdx, order, nil
}

// mvSeedDiscussTasks creates initial DAG tasks with assignee affinity in topological order
// when the board has no open tasks yet.
func mvSeedDiscussTasks(c *mvDiscussCtx) error {
	if c.skipSeed {
		return nil
	}
	_, openTasks, err := board.TaskList(c.pdir, "open", nil, "")
	if err != nil {
		return fmt.Errorf("读取任务池失败：%w", err)
	}
	if len(openTasks) > 0 {
		return nil
	}
	_, err = mvSeedWaveTasks(c, nil, "", 1)
	return err
}

// mvSeedWaveTasks seeds one topological wave of DAG tasks (initial or steer follow-up),
// filtering to onlyTags when non-empty and keeping board verify_cmd clear for symbolic auto/none modes.
func mvSeedWaveTasks(c *mvDiscussCtx, onlyTags map[string]bool, steerMsg string, wave int) (int, error) {
	order := c.topoOrder
	if len(order) != len(c.branches) {
		order = make([]int, len(c.branches))
		for i := range c.branches {
			order[i] = i
		}
	}
	tagToTaskID := make(map[string]int, len(c.branches))
	seeded := 0
	for _, idx := range order {
		br := c.branches[idx]
		if br.isLead {
			continue
		}
		if len(onlyTags) > 0 && !onlyTags[strings.ToLower(br.tag)] {
			continue
		}
		var deps []int
		for _, depTag := range br.afterTags {
			depKey := strings.ToLower(mvSafeTag(depTag, depTag))
			if tid, ok := tagToTaskID[depKey]; ok {
				deps = append(deps, tid)
			}
		}
		taskVerify := br.verifyCmd
		if safety.IsVerifyAuto(taskVerify) || safety.IsVerifyOptOut(taskVerify) {
			taskVerify = ""
		}
		verifyCWD := ""
		if taskVerify != "" {
			verifyCWD = br.cwd
		}
		title := br.tag
		body := br.role
		if wave > 1 && strings.TrimSpace(steerMsg) != "" {
			title = fmt.Sprintf("%s (wave %d)", br.tag, wave)
			body = fmt.Sprintf("%s\n\n## Wave %d 追问指令\n\n%s", br.role, wave, strings.TrimSpace(steerMsg))
		}
		tid, aerr := board.TaskAddAssigned(c.pdir, title, body, nil, deps, br.tag, taskVerify, verifyCWD, store.PeerFrom(), c.from, false)
		if aerr != nil {
			return seeded, fmt.Errorf("播种节点 @%s 任务失败：%w", br.tag, aerr)
		}
		tagToTaskID[strings.ToLower(br.tag)] = tid
		seeded++
	}
	return seeded, nil
}

func mvCapRunes(s string, maxRunes int) string {
	s = strings.TrimSpace(s)
	if maxRunes <= 0 {
		return s
	}
	r := []rune(s)
	if len(r) <= maxRunes {
		return s
	}
	return string(r[:maxRunes]) + "…"
}

// mvBuildUpstreamContext renders a concise structured summary of completed upstream
// DAG dependency tasks, recursively expanding split subtrees and preserving every
// upstream header + worktree coordinate under a per-task rune budget.
func mvBuildUpstreamContext(c *mvDiscussCtx, depIDs []int) string {
	if len(depIDs) == 0 {
		return ""
	}
	perResultRunes := 1400
	if len(depIDs) > 2 {
		perResultRunes = 3600 / len(depIDs)
		if perResultRunes < 300 {
			perResultRunes = 300
		}
	}
	var sb strings.Builder
	seen := make(map[int]bool, len(depIDs))
	var visit func(id int, indent string)
	visit = func(id int, indent string) {
		if seen[id] {
			return
		}
		seen[id] = true
		t, children, _, err := board.TaskShow(c.pdir, id)
		if err != nil {
			return
		}
		meta := fmt.Sprintf("status=%s", t.Status)
		if t.Owner != "" {
			meta += ", owner=" + t.Owner
		}
		fmt.Fprintf(&sb, "%s- T#%d [%s]（%s）\n", indent, t.ID, t.Title, meta)
		if t.Owner != "" {
			ownerDir := c.a.topicDir(t.Owner)
			if wt := gitwt.ReadInfo(ownerDir); wt.Path != "" && wt.Cleaned == "" {
				fmt.Fprintf(&sb, "%s  worktree: %s（分支：%s，基线：%s）\n", indent, wt.Path, wt.Branch, wt.BaseSHA)
			}
		}
		if res := mvCapRunes(t.Result, perResultRunes); res != "" {
			fmt.Fprintf(&sb, "%s  结论：%s\n", indent, res)
		}
		if t.Status == "split" && len(children) > 0 {
			for _, ch := range children {
				visit(ch.ID, indent+"  ")
			}
		}
	}
	for _, depID := range depIDs {
		visit(depID, "")
	}
	return strings.TrimSpace(sb.String())
}

// [INPUT]: 依赖 internal/gitwt、internal/store 与同包 multi_common.go、branch_common.go 的并发和分支底座
// [OUTPUT]: 提供 mvParseSpawnInput 多分段输入解析器、跨 Agent 模型名映射器与 cmdSpawn 并行扇出命令（worker Wait=true 排队避免同 scope 误报 rc=3）
// [POS]: internal/cmd 的多分支并行探路调度器，支持同题异构 Agent 并发派发、隔离 worktree 与汇总收敛
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package cmd

import (
	"bytes"
	"fmt"
	"github.com/exposir/agent-peer/internal/store"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
)

// ---------- spawn ----------

type mvSpawnBlock struct {
	tag     string
	agent   string
	body    string
	safeTag string
}

type mvSpawnParsed struct {
	preamble string
	blocks   []mvSpawnBlock
}

func mvParseSpawnInput(raw string) (*mvSpawnParsed, error) {
	lines := mvSplitLines(raw)
	var preambleParts []string
	var blocks []mvSpawnBlock
	curTag := ""
	curAg := ""
	inBlock := false
	var curLines []string

	flush := func() error {
		if !inBlock {
			return nil
		}
		body := strings.TrimSpace(strings.Join(curLines, "\n"))
		if curTag == "preamble" {
			if body != "" {
				preambleParts = append(preambleParts, body)
			}
		} else {
			if body == "" {
				return fmt.Errorf("spawn 子任务 @%s 内容为空", curTag)
			}
			blocks = append(blocks, mvSpawnBlock{tag: curTag, agent: curAg, body: body})
		}
		curTag, curAg, curLines, inBlock = "", "", nil, false
		return nil
	}

	for _, line := range lines {
		if tag, ag, ok := mvParseHeader(line); ok {
			if err := flush(); err != nil {
				return nil, err
			}
			if strings.ToLower(tag) == "preamble" {
				if ag != "" {
					return nil, fmt.Errorf("@preamble 不能指定 agent")
				}
				curTag = "preamble"
			} else {
				curTag, curAg = tag, ag
			}
			curLines = nil
			inBlock = true
			continue
		}
		if !inBlock {
			if strings.TrimSpace(line) != "" {
				return nil, fmt.Errorf("spawn 输入需以 @标签（可选首块 @preamble）分块列出各路子任务")
			}
			continue
		}
		curLines = append(curLines, line)
	}
	if err := flush(); err != nil {
		return nil, err
	}
	if len(blocks) == 0 {
		return nil, fmt.Errorf("spawn 至少需要 1 个 @标签 子任务块")
	}
	if len(blocks) > 100 {
		return nil, fmt.Errorf("spawn 单批最多 100 路（当前 %d 路）", len(blocks))
	}
	for i := range blocks {
		blocks[i].safeTag = mvSafeTag(blocks[i].tag, fmt.Sprintf("s%d", i+1))
	}
	return &mvSpawnParsed{
		preamble: strings.Join(preambleParts, "\n\n"),
		blocks:   blocks,
	}, nil
}

func mvSpawnAdaptModel(ag, raw string) string {
	if raw == "" {
		return ""
	}
	base := raw
	eff := ""
	if idx := strings.IndexByte(raw, '#'); idx >= 0 {
		base = raw[:idx]
		eff = raw[idx+1:]
	}
	prov := ""
	core := base
	if idx := strings.IndexByte(core, ':'); idx >= 0 {
		prov = core[:idx]
		core = core[idx+1:]
	}
	core = strings.TrimSuffix(core, "[1m]")
	if core == "deepseek1214" || core == "group/deepseek1214" {
		if eff == "" {
			eff = "max"
		}
		switch ag {
		case "dst":
			if prov == "" {
				prov = "magpie"
			}
			return prov + ":group/deepseek1214#" + eff
		case "claude":
			return "group/deepseek1214[1m]#" + eff
		case "codex":
			return "group/deepseek1214#" + eff
		default:
			return "group/deepseek1214"
		}
	}
	return raw
}

func mvSpawnModelForAgent(a *App, ag, explicit string) string {
	raw := explicit
	if raw == "" {
		upper := strings.ToUpper(ag)
		raw = mvPeerSetting(a, "spawn_"+ag+"_model", "PEER_SPAWN_"+upper+"_MODEL")
		if raw == "" {
			raw = mvPeerSetting(a, "spawn_model", "PEER_SPAWN_MODEL")
			if raw == "" {
				raw = "deepseek1214"
			}
		}
	}
	return mvSpawnAdaptModel(ag, raw)
}

func mvSpawnPrompt(idx, k int, from, tag, preamble, tbody string) string {
	pre := preamble
	if pre == "" {
		pre = "只读排查与资料核实，只摆核实过的事实与证据。"
	}
	var sb strings.Builder
	fmt.Fprintf(&sb, "[广度探路分支 %d/%d] 你在一个独立的只读会话里负责主话题 %s 的第 %d/%d 路调查方向（标签：%s）。严禁修改、创建或删除工作区文件；不要反问用户。\n\n", idx, k, from, idx, k, tag)
	fmt.Fprintf(&sb, "## 公共背景与边界\n\n%s\n\n", pre)
	fmt.Fprintf(&sb, "## 本路专属任务\n\n%s", tbody)
	if !strings.Contains(preamble, "输出要求") && !strings.Contains(preamble, "输出格式") && !strings.Contains(preamble, "四格输出") {
		sb.WriteString("\n\n## 输出要求\n\n控制在 350 字以内，直接给出：核心方案或发现、关键证据（文件路径:行号、命令输出或明确出处链接）、适用前提与已知局限；未核实的明确标「未证实」。")
	}
	sb.WriteString("\n")
	return sb.String()
}

func mvTailLinesPrefixed(s string, n int, prefix string) string {
	if s == "" {
		return ""
	}
	trimmed := strings.TrimRight(s, "\n")
	if trimmed == "" {
		return ""
	}
	lines := strings.Split(trimmed, "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	var sb strings.Builder
	for _, ln := range lines {
		sb.WriteString(prefix)
		sb.WriteString(ln)
		sb.WriteByte('\n')
	}
	return sb.String()
}

func (a *App) cmdSpawn(args []string) int {
	singleAgent := ""
	mixSpec, optN, optParallel, optTimeout := "", "", "", ""
	scope := store.DefaultScope()
	from, cwd, model := "", "", ""
	eachRaw, eachLabel := "", ""
	forceAnchor, offline := false, false

	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		norm, ok := mvNormAgent(a, args[0])
		if !ok {
			return 1
		}
		singleAgent = norm
		args = args[1:]
	}
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--mix":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			mixSpec = v
		case "-n", "--count":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			optN = v
		case "--parallel":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			optParallel = v
		case "--timeout":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			optTimeout = v
		case "--scope":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			scope = v
		case "--from":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			from = v
		case "--cwd":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			cwd = v
		case "--model":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			model = v
		case "--each":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			eachRaw = v
		case "--each-label":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			eachLabel = v
		case "--anchor":
			forceAnchor = true
		case "--offline":
			offline = true
		default:
			if singleAgent == "" {
				if ag, err := store.NormalizeAgent(args[i]); err == nil {
					singleAgent = ag
					continue
				}
			}
			a.errf("peer: 未知参数：%s", args[i])
			return 1
		}
	}
	if err := mvCheckScope(scope); err != nil {
		a.errf("peer: %s", err)
		return 1
	}
	if singleAgent != "" && mixSpec != "" {
		a.errf("peer: spawn 不能同时指定单个 agent（%s）和 --mix", singleAgent)
		return 1
	}
	if from != "" && forceAnchor {
		a.errf("peer: spawn 不能同时指定 --from 和 --anchor")
		return 1
	}
	if optN != "" {
		if !mvIsDigits(optN) {
			a.errf("peer: -n 路数必须是 1..50 的整数：%s", optN)
			return 1
		}
		n, err := strconv.Atoi(optN)
		if err != nil || n < 1 || n > 50 {
			a.errf("peer: -n 路数必须是 1..50 的整数：%s", optN)
			return 1
		}
	}
	if optParallel == "" {
		optParallel = mvPeerSetting(a, "spawn_parallel", "PEER_SPAWN_PARALLEL")
		if optParallel == "" {
			optParallel = "20"
		}
	}
	if !mvIsDigits(optParallel) || func() bool { n, err := strconv.Atoi(optParallel); return err != nil || n < 1 }() {
		a.errf("peer: --parallel 必须是正整数：%s", optParallel)
		return 1
	}
	if optTimeout == "" {
		optTimeout = mvPeerSetting(a, "spawn_timeout", "PEER_SPAWN_TIMEOUT")
		if optTimeout == "" {
			optTimeout = "600"
		}
	}
	if !mvIsDigits(optTimeout) || func() bool { n, err := strconv.Atoi(optTimeout); return err != nil || n < 1 }() {
		a.errf("peer: --timeout 必须是正整数：%s", optTimeout)
		return 1
	}
	if cwd != "" && !mvCheckCWD(a, cwd) {
		return 1
	}
	parallelN, _ := strconv.Atoi(optParallel)
	timeoutN, _ := strconv.Atoi(optTimeout)

	// Build interleaved slot pool.
	var slotPool []string
	if singleAgent != "" {
		slotPool = []string{singleAgent}
	} else {
		if mixSpec == "" {
			mixSpec = mvPeerSetting(a, "spawn_mix", "PEER_SPAWN_MIX")
			if mixSpec == "" {
				mixSpec = "claude:15"
			}
		}
		var mixAgents []string
		var mixCounts []int
		rest := mixSpec + ","
		for rest != "" {
			idx := strings.Index(rest, ",")
			pair := rest[:idx]
			rest = rest[idx+1:]
			if strings.TrimSpace(pair) == "" {
				continue
			}
			colon := strings.Index(pair, ":")
			if colon < 0 {
				a.errf("peer: --mix 格式应为 agent:数量（逗号分隔，如 dst:5,claude:5,codex:5）：%s", pair)
				return 1
			}
			rawAg := pair[:colon]
			cntStr := pair[colon+1:]
			norm, ok := mvNormAgent(a, rawAg)
			if !ok {
				return 1
			}
			if !mvIsDigits(cntStr) {
				a.errf("peer: --mix 数量必须是正整数：%s", pair)
				return 1
			}
			cnt, err := strconv.Atoi(cntStr)
			if err != nil || cnt < 1 {
				a.errf("peer: --mix 数量必须是正整数：%s", pair)
				return 1
			}
			mixAgents = append(mixAgents, norm)
			mixCounts = append(mixCounts, cnt)
		}
		if len(mixAgents) == 0 {
			a.errf("peer: --mix 不能为空")
			return 1
		}
		for {
			rem := false
			for idx := range mixAgents {
				if mixCounts[idx] > 0 {
					slotPool = append(slotPool, mixAgents[idx])
					mixCounts[idx]--
					if mixCounts[idx] > 0 {
						rem = true
					}
				}
			}
			if !rem {
				break
			}
		}
	}

	rawIn := a.readAllStdin()
	if strings.TrimSpace(rawIn) == "" {
		a.errf("peer: 消息为空（从 stdin 传入，例如 heredoc）")
		return 1
	}
	if eachRaw != "" {
		expanded, eerr := mvExpandSpawnEach(rawIn, eachLabel, eachRaw)
		if eerr != nil {
			a.errf("peer: %s", eerr)
			return 1
		}
		rawIn = expanded
	}
	parsed, err := mvParseSpawnInput(rawIn)
	if err != nil {
		a.errf("peer: %s", err)
		return 1
	}
	k := len(parsed.blocks)
	if optN != "" {
		wantN, _ := strconv.Atoi(optN)
		if k != wantN {
			a.errf("peer: spawn 指定了 -n %s，但输入包含 %d 个子任务块", optN, k)
			return 1
		}
	}

	taskTags := make([]string, k)
	taskAgents := make([]string, k)
	taskModels := make([]string, k)
	for i, blk := range parsed.blocks {
		taskTags[i] = blk.safeTag
		ag := ""
		if blk.agent != "" {
			norm, ok := mvNormAgent(a, blk.agent)
			if !ok {
				return 1
			}
			ag = norm
		} else {
			ag = slotPool[i%len(slotPool)]
		}
		if !mvCheckCLI(a, ag) {
			return 1
		}
		taskAgents[i] = ag
		taskModels[i] = mvSpawnModelForAgent(a, ag, model)
	}

	pdir := ""
	isAnchor := false
	if !forceAnchor && from == "" {
		from = a.Cfg.ScopeActiveMainTopic(scope)
	}
	if from != "" {
		if err := mvCheckTopic(from); err != nil {
			a.errf("peer: %s", err)
			return 1
		}
		pdir = a.topicDir(from)
		if !mvFileExists(filepath.Join(pdir, "meta")) {
			a.errf("peer: 主话题不存在：%s", from)
			return 1
		}
		if parent := store.ReadTrim(filepath.Join(pdir, "parent")); parent != "" {
			a.errf("peer: %s 本身是分支，从主话题分出：--from %s", from, parent)
			return 1
		}
		if cwd == "" {
			cwd = store.MetaGet(pdir, "cwd")
		}
	} else {
		base := "spawn-" + mvTimestampCompact()
		from = base
		idxT := 1
		for mvDirExists(a.topicDir(from)) {
			idxT++
			from = fmt.Sprintf("%s-%d", base, idxT)
		}
		pdir = a.topicDir(from)
		if cwd == "" {
			cwd, _ = os.Getwd()
		}
		if !mvCheckCWD(a, cwd) {
			return 1
		}
		_ = os.MkdirAll(filepath.Join(pdir, "raw"), 0o755)
		_ = store.MetaWrite(pdir, taskAgents[0], "anchor", cwd)
		_ = store.AppendUniqueLine(a.Cfg.CurrentFile(scope, ".topics"), from)
		isAnchor = true
	}
	if !mvCheckCWD(a, cwd) {
		return 1
	}

	var mixParts []string
	for _, uag := range store.AgentOrder {
		cnt := 0
		for _, ag := range taskAgents {
			if ag == uag {
				cnt++
			}
		}
		if cnt > 0 {
			mixParts = append(mixParts, fmt.Sprintf("%s×%d", uag, cnt))
		}
	}
	mixSummary := strings.Join(mixParts, ", ")
	if isAnchor {
		body := fmt.Sprintf("[广度探路] 新建聚合锚点 %s：共 %d 路（%s）", from, k, mixSummary)
		if parsed.preamble != "" {
			body += "\n\n" + parsed.preamble
		}
		_ = store.AppendTranscript(pdir, store.PeerFrom()+" → spawn", body)
	}

	branchNames := make([]string, 0, k)
	branchDirs := make([]string, 0, k)
	prompts := make([]string, k)
	n := 1
	for i := 0; i < k; i++ {
		var b string
		for {
			b = fmt.Sprintf("%s.b%d-%s", from, n, taskTags[i])
			if !mvDirExists(a.topicDir(b)) {
				break
			}
			n++
		}
		n++
		bdir := a.topicDir(b)
		_ = os.MkdirAll(bdir, 0o755)
		_ = os.WriteFile(filepath.Join(bdir, "parent"), []byte(from+"\n"), 0o644)
		_ = os.WriteFile(filepath.Join(bdir, "task"), []byte(parsed.blocks[i].body+"\n"), 0o644)
		mvAppendLine(filepath.Join(pdir, "branches"), b)
		branchNames = append(branchNames, b)
		branchDirs = append(branchDirs, bdir)
		prompts[i] = mvSpawnPrompt(i+1, k, from, taskTags[i], parsed.preamble, parsed.blocks[i].body)
	}

	a.errf("[peer] spawn 启动：主话题=%s 共 %d 路（%s），并发上限=%d，单路超时=%ss", from, k, mixSummary, parallelN, optTimeout)
	sigCtx, stopTrap := mvSignalContext(a, func() []string { return branchDirs })
	defer stopTrap()

	outs := make([]string, k)
	errsOut := make([]string, k)
	wrcs := make([]int, k)
	sem := make(chan struct{}, parallelN)
	var wg sync.WaitGroup
	stagger := mvStaggerSeconds("PEER_SPAWN_STAGGER", 0.15)
	workerOffline := offline || os.Getenv("PEER_OFFLINE") != ""
	for i := 0; i < k; i++ {
		if sigCtx.Err() != nil {
			break
		}
		i := i
		wg.Add(1)
		go func() {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
			case <-sigCtx.Done():
				wrcs[i] = 143
				return
			}
			defer func() { <-sem }()
			var ob, eb bytes.Buffer
			wa := mvWorkerApp(a, parallelN, &ob, &eb)
			rc := multiRunAsk(wa, AskOpts{
				Ctx:        sigCtx,
				Topic:      branchNames[i],
				Agent:      taskAgents[i],
				Scope:      scope,
				CWD:        cwd,
				Wait:       true,
				Model:      taskModels[i],
				Readonly:   true,
				Offline:    workerOffline,
				Msg:        prompts[i],
				TimeoutSec: timeoutN,
				Out:        &ob,
				Err:        &eb,
			})
			outs[i] = ob.String()
			errsOut[i] = eb.String()
			wrcs[i] = rc
		}()
		if i < k-1 {
			mvSleepStagger(stagger)
		}
	}
	wg.Wait()
	interrupted := sigCtx.Err() != nil
	stopTrap()
	if interrupted {
		return 143
	}

	okCnt, failCnt := 0, 0
	firstErrRC := 2
	for i := 0; i < k; i++ {
		if wrcs[i] == 0 {
			okCnt++
		} else {
			failCnt++
			if failCnt == 1 {
				firstErrRC = wrcs[i]
			}
		}
	}

	base := filepath.Join(pdir, "spawn-"+mvTimestampCompact())
	reportFile := base + ".md"
	repI := 1
	for mvFileExists(reportFile) {
		repI++
		reportFile = fmt.Sprintf("%s-%d.md", base, repI)
	}

	var sb strings.Builder
	fmt.Fprintf(&sb, "# Spawn 汇总：主话题=%s 成功=%d/%d（%s）\n", from, okCnt, k, mixSummary)
	fmt.Fprintf(&sb, "汇总文件：%s\n", reportFile)
	fmt.Fprintf(&sb, "分支列表：%s\n\n", strings.Join(branchNames, " "))
	for i := 0; i < k; i++ {
		modelSuffix := ""
		if taskModels[i] != "" {
			modelSuffix = " · " + taskModels[i]
		}
		if wrcs[i] == 0 {
			fmt.Fprintf(&sb, "## [%d/%d] %s（%s%s · 成功）\n\n", i+1, k, branchNames[i], taskAgents[i], modelSuffix)
			sb.WriteString(outs[i])
			sb.WriteString("\n")
		} else {
			fmt.Fprintf(&sb, "## [%d/%d] %s（%s%s · 失败 rc=%d）\n\n", i+1, k, branchNames[i], taskAgents[i], modelSuffix, wrcs[i])
			sb.WriteString(mvTailLinesPrefixed(errsOut[i], 5, "  "))
			sb.WriteString("\n")
		}
	}
	reportContent := sb.String()
	mvWriteFile(reportFile, reportContent)
	a.errf("[peer] spawn 完成：主话题=%s 成功=%d/%d 失败=%d 汇总=%s", from, okCnt, k, failCnt, reportFile)
	_, _ = io.WriteString(a.Stdout, reportContent)
	if okCnt == 0 {
		return firstErrRC
	}
	return 0
}

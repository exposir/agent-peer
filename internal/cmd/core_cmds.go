// [INPUT]: 依赖 internal/adapter、internal/store 与同包 core_run.go 的 runAsk 及模型/路径辅助
// [OUTPUT]: 提供 cmdAsk、cmdSayOrNew、cmdAdopt、cmdList、cmdShow、cmdCurrent 与 cmdAttach 基础会话子命令
// [POS]: internal/cmd 的单话题交互与会话查询命令集，解析 CLI 参数并委托 runAsk 执行
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package cmd

import (
	"fmt"
	"github.com/exposir/agent-peer/internal/adapter"
	"github.com/exposir/agent-peer/internal/store"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
)

func (a *App) cmdAsk(args []string) int {
	topic := ""
	if len(args) > 0 {
		topic = args[0]
	}
	if topic == "" {
		a.errf("peer: ask 需要话题名")
		return 1
	}
	if err := coreCheckTopic(topic); err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	args = args[1:]

	agent, cwd, scope, uses, model := "", "", "", "", ""
	wait, readonly, offline := false, false, false
	for len(args) > 0 {
		arg := args[0]
		switch arg {
		case "--scope":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			scope = args[1]
			if err := coreCheckScope(scope); err != nil {
				a.errf("peer: %v", err)
				return 1
			}
			args = args[2:]
		case "--agent":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			ag, err := coreNormalizeAgent(args[1])
			if err != nil {
				a.errf("peer: %v", err)
				return 1
			}
			agent = ag
			args = args[2:]
		case "--cwd":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			cwd = args[1]
			args = args[2:]
		case "--wait":
			wait = true
			args = args[1:]
		case "--readonly":
			readonly = true
			args = args[1:]
		case "--offline":
			offline = true
			args = args[1:]
		case "--uses":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			uses = args[1]
			args = args[2:]
		case "--model":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			model = args[1]
			args = args[2:]
		default:
			a.errf("peer: 未知参数：%s", arg)
			return 1
		}
	}
	if err := coreCheckUses(uses); err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	msg := strings.TrimRight(a.readAllStdin(), "\n")
	if strings.TrimSpace(msg) == "" {
		a.errf("peer: 消息为空（从 stdin 传入，例如 heredoc）")
		return 1
	}
	return a.runAsk(AskOpts{
		Topic:    topic,
		Agent:    agent,
		Scope:    scope,
		CWD:      cwd,
		Wait:     wait,
		Uses:     uses,
		Model:    model,
		Readonly: effectiveReadonly(readonly),
		Offline:  effectiveOffline(offline),
		Msg:      msg,
	})
}

// ---------- say / new ----------

func (a *App) cmdSayOrNew(mode string, args []string) int {
	agent := ""
	if len(args) > 0 && args[0] != "" && !strings.HasPrefix(args[0], "--") {
		ag, err := coreNormalizeAgent(args[0])
		if err != nil {
			a.errf("peer: %v", err)
			return 1
		}
		agent = ag
		args = args[1:]
	}
	scope := coreDefaultScope()
	cwd, uses, model := "", "", ""
	wait, readonly, offline := false, false, false
	for len(args) > 0 {
		arg := args[0]
		switch arg {
		case "--scope":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			scope = args[1]
			args = args[2:]
		case "--cwd":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			cwd = args[1]
			args = args[2:]
		case "--wait":
			wait = true
			args = args[1:]
		case "--readonly":
			readonly = true
			args = args[1:]
		case "--offline":
			offline = true
			args = args[1:]
		case "--uses":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			uses = args[1]
			args = args[2:]
		case "--model":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			model = args[1]
			args = args[2:]
		default:
			if agent == "" {
				if ag, ok := coreKnownAgent(arg); ok {
					agent = ag
					args = args[1:]
					continue
				}
			}
			a.errf("peer: 未知参数：%s", arg)
			return 1
		}
	}
	if err := coreCheckScope(scope); err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	if err := coreCheckUses(uses); err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	msg := strings.TrimRight(a.readAllStdin(), "\n")
	if strings.TrimSpace(msg) == "" {
		a.errf("peer: 消息为空（从 stdin 传入，例如 heredoc）")
		return 1
	}
	if cwd != "" {
		if err := store.CheckCWD(cwd); err != nil {
			a.errf("peer: %v", err)
			return 1
		}
	}
	if agent == "" {
		for _, cand := range store.AgentOrder {
			if _, err := exec.LookPath(store.AgentCLI(cand)); err == nil {
				agent = cand
				break
			}
		}
		if agent == "" {
			a.errf("peer: 没有可用的 agent 命令行（%s 都没装）", strings.Join(store.AgentOrder, " "))
			return 1
		}
		a.errf("[peer] 未指定 agent，按优先顺序用 %s", agent)
	}
	if err := adapter.CheckCLI(agent); err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	topic := ""
	if mode == "say" {
		cf := a.Cfg.CurrentFile(scope, agent)
		if coreFileExists(cf) {
			topic = a.readCurrent(scope, agent)
		}
	}
	isNew := false
	if topic == "" {
		topic = a.coreNewTopicName(agent, model)
		isNew = true
	}
	lm := a.LM
	if lm == nil {
		lm = store.NewLockManager()
		a.LM = lm
	}
	if rc := a.Cfg.Admit(lm, topic, scope, wait, a.Stderr); rc != 0 {
		return 3
	}
	defer lm.ReleaseAll()
	_ = a.saveCurrent(scope, agent, topic)
	if isNew {
		a.errf("[peer] 新话题 %s（作用域 %s 下 %s 的当前话题）", topic, scope, agent)
	}
	return a.runAsk(AskOpts{
		Topic:     topic,
		Agent:     agent,
		Scope:     scope,
		CWD:       cwd,
		Wait:      wait,
		Uses:      uses,
		Model:     model,
		Readonly:  readonly,
		Offline:   offline,
		Msg:       msg,
		KeepLocks: true,
	})
}

// ---------- adopt / list / show / current / attach ----------

func (a *App) cmdAdopt(args []string) int {
	topic := ""
	if len(args) > 0 {
		topic = args[0]
	}
	if topic == "" {
		a.errf("peer: adopt 需要话题名")
		return 1
	}
	if err := coreCheckTopic(topic); err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	args = args[1:]
	agent, session, cwd := "", "", ""
	for len(args) > 0 {
		arg := args[0]
		switch arg {
		case "--agent":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			ag, err := coreNormalizeAgent(args[1])
			if err != nil {
				a.errf("peer: %v", err)
				return 1
			}
			agent = ag
			args = args[2:]
		case "--session":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			session = args[1]
			args = args[2:]
		case "--cwd":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			cwd = args[1]
			args = args[2:]
		default:
			a.errf("peer: 未知参数：%s", arg)
			return 1
		}
	}
	if agent == "" || session == "" {
		a.errf("peer: adopt 需要 --agent 和 --session")
		return 1
	}
	dir := a.topicDir(topic)
	if coreFileExists(filepath.Join(dir, "meta")) {
		a.errf("peer: 话题 %s 已存在（%s %s）", topic, store.MetaGet(dir, "agent"), store.MetaGet(dir, "session"))
		return 1
	}
	if cwd == "" {
		cwd = corePwd()
	}
	_ = store.MetaWrite(dir, agent, session, cwd)
	_ = store.AppendTranscript(dir, "登记", fmt.Sprintf("接管已有 %s 会话 %s（之前的对话在该 agent 自己的会话记录里）", agent, session))
	_ = store.StateWrite(dir, "waiting", 0, "", "接管已有 "+agent+" 会话")
	a.outf("已登记：%s → %s %s", topic, agent, session)
	return 0
}

func (a *App) cmdList() int {
	topicsDir := filepath.Join(a.Cfg.PeerHome, "topics")
	if !coreDirExists(topicsDir) {
		a.outf("（暂无话题）")
		return 0
	}
	entries, err := os.ReadDir(topicsDir)
	if err != nil {
		return 0
	}
	lines := make([]string, len(entries))
	workers := 16
	if len(entries) < workers {
		workers = len(entries)
	}
	if workers > 0 {
		idxCh := make(chan int, len(entries))
		for i := range entries {
			idxCh <- i
		}
		close(idxCh)
		var wg sync.WaitGroup
		wg.Add(workers)
		for w := 0; w < workers; w++ {
			go func() {
				defer wg.Done()
				for idx := range idxCh {
					e := entries[idx]
					if !e.IsDir() {
						continue
					}
					d := filepath.Join(topicsDir, e.Name())
					metaPath := filepath.Join(d, "meta")
					if !coreFileExists(metaPath) {
						continue
					}
					meta := store.ParseKV(metaPath)
					lines[idx] = fmt.Sprintf("%-32s %-9s %-40s 轮次=%-3d %s",
						e.Name(), meta["agent"], meta["session"], store.Turns(d),
						coreMtimeCompact(filepath.Join(d, "transcript.md")))
				}
			}()
		}
		wg.Wait()
	}
	for _, ln := range lines {
		if ln != "" {
			a.outf("%s", ln)
		}
	}
	return 0
}

func (a *App) cmdShow(args []string) int {
	topic := ""
	scope := coreDefaultScope()
	n := ""
	if len(args) > 0 && args[0] != "" && !strings.HasPrefix(args[0], "--") {
		topic = args[0]
		args = args[1:]
	}
	for len(args) > 0 {
		arg := args[0]
		switch arg {
		case "--scope":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			scope = args[1]
			args = args[2:]
		case "--tail":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			n = args[1]
			args = args[2:]
		default:
			a.errf("peer: 未知参数：%s", arg)
			return 1
		}
	}
	if err := coreCheckScope(scope); err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	agent := ""
	if topic == "" {
		agent = a.readLastAgent(scope)
		if agent == "" {
			a.errf("peer: 作用域 %s 还没用过 agent，show 需要话题名", scope)
			return 1
		}
	} else if !coreDirExists(a.topicDir(topic)) {
		if ag, ok := coreKnownAgent(topic); ok {
			agent = ag
		}
	}
	if agent != "" {
		topic = a.readCurrent(scope, agent)
		if topic == "" {
			a.errf("peer: 作用域 %s 里 %s 没有当前话题", scope, agent)
			return 1
		}
	}
	if err := coreCheckTopic(topic); err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	dir := a.topicDir(topic)
	tr := filepath.Join(dir, "transcript.md")
	if !coreFileExists(tr) {
		a.errf("peer: 没有话题：%s", topic)
		return 1
	}
	a.outf("# %s（%s %s，cwd=%s）", topic, store.MetaGet(dir, "agent"),
		store.MetaGet(dir, "session"), store.MetaGet(dir, "cwd"))
	if n != "" {
		return a.coreTailTranscript(tr, n)
	}
	b, err := os.ReadFile(tr)
	if err != nil {
		return 1
	}
	_, _ = a.Stdout.Write(b)
	return 0
}

func (a *App) coreTailTranscript(path, nStr string) int {
	n, err := strconv.Atoi(nStr)
	if err != nil {
		a.errf("tail: %s: invalid number of lines", nStr)
		return 1
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return 1
	}
	s := string(b)
	if s == "" || n == 0 {
		return 0
	}
	lines := coreSplitLines(s)
	if n < 0 {
		skip := -n - 1
		if skip >= len(lines) {
			return 0
		}
		lines = lines[skip:]
	} else if n < len(lines) {
		lines = lines[len(lines)-n:]
	}
	for _, ln := range lines {
		fmt.Fprintln(a.Stdout, ln)
	}
	return 0
}

func (a *App) cmdCurrent(args []string) int {
	scope := coreDefaultScope()
	for len(args) > 0 {
		arg := args[0]
		switch arg {
		case "--scope":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			scope = args[1]
			args = args[2:]
		default:
			a.errf("peer: 未知参数：%s", arg)
			return 1
		}
	}
	if err := coreCheckScope(scope); err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	d := a.currentDir(scope)
	if !coreDirExists(d) {
		a.outf("（作用域 %s 没有当前话题）", scope)
		return 0
	}
	entries, err := os.ReadDir(d)
	if err == nil {
		for _, e := range entries {
			if e.IsDir() || strings.HasPrefix(e.Name(), ".") {
				continue
			}
			a.outf("%-9s %s", e.Name(), coreReadTrimNL(filepath.Join(d, e.Name())))
		}
	}
	last := filepath.Join(d, ".last")
	if coreFileExists(last) {
		a.outf("最近使用：%s", coreReadTrimNL(last))
	}
	return 0
}

func (a *App) cmdAttach(args []string) int {
	topic := ""
	if len(args) > 0 {
		topic = args[0]
	}
	if topic == "" {
		a.errf("peer: attach 需要话题名")
		return 1
	}
	if err := coreCheckTopic(topic); err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	args = args[1:]
	scope := coreDefaultScope()
	for len(args) > 0 {
		arg := args[0]
		switch arg {
		case "--scope":
			if len(args) < 2 {
				a.errf("peer: %s 需要参数", arg)
				return 1
			}
			scope = args[1]
			args = args[2:]
		default:
			a.errf("peer: 未知参数：%s", arg)
			return 1
		}
	}
	if err := coreCheckScope(scope); err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	d := a.topicDir(topic)
	if !coreFileExists(filepath.Join(d, "meta")) {
		a.errf("peer: 话题不存在：%s（用 peer.sh list 查）", topic)
		return 1
	}
	if store.MetaGet(d, "session") == "anchor" {
		a.errf("peer: 话题 %s 是聚合锚点（无单一会话），不能 attach 为续聊话题", topic)
		return 1
	}
	agent, err := coreNormalizeAgent(store.MetaGet(d, "agent"))
	if err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	_ = a.saveCurrent(scope, agent, topic)
	a.errf("[peer] 已接回话题 %s（作用域 %s 下 %s 的当前话题，会话=%s 轮次=%d）",
		topic, scope, agent, store.MetaGet(d, "session"), store.Turns(d))
	return 0
}

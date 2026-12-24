// [INPUT]: 依赖 internal/adapter、internal/gitwt、internal/store 与同包 multiRunAsk/multi_common.go
// [OUTPUT]: 提供 cmdVerify 独立交叉评审与测试命令（执行测试脚本、提取 Git diff 并调度独立评审话题裁决）
// [POS]: internal/cmd 的质量验证门禁子命令实现，由 Dispatch 按 verify 动作分发调用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package cmd

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/exposir/agent-peer/internal/adapter"
	"github.com/exposir/agent-peer/internal/gitwt"
	"github.com/exposir/agent-peer/internal/store"
)

var (
	verifyVerdictPassRe = regexp.MustCompile(`(?im)^[ \t]*(\*\*)?VERDICT:[ \t]*PASS(\*\*)?\b`)
	verifyVerdictFailRe = regexp.MustCompile(`(?im)^[ \t]*(\*\*)?VERDICT:[ \t]*FAIL(\*\*)?\b`)
)

func verifyAppendLog(path, content string) {
	_ = os.MkdirAll(filepath.Dir(path), 0o755)
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = f.WriteString(content)
}

func verifyFailSig(report string) string {
	lines := strings.Split(report, "\n")
	rest := ""
	if len(lines) > 1 {
		rest = strings.Join(lines[1:], "\n")
	}
	one := strings.Join(strings.Fields(rest), " ")
	r := []rune(one)
	if len(r) > 240 {
		one = string(r[:240])
	}
	return one
}

func verifyReviewPrompt(topic, goalTxt, vcwd, wtBranch, gitSt, diffStat, diffBody, vcmd string, cmdRC int, cmdOut, rubric string) string {
	goal := goalTxt
	if goal == "" {
		goal = fmt.Sprintf("（见工作目录改动与话题 %s）", topic)
	}
	branchNote := ""
	if wtBranch != "" {
		branchNote = "，分支 " + wtBranch
	}
	if gitSt == "" {
		gitSt = "（工作区干净）"
	}
	if diffStat == "" {
		diffStat = "（无提交 diff，请结合工作目录与验证输出检查）"
	}
	if diffBody == "" {
		diffBody = "（无 diff 文本）"
	}
	var sb strings.Builder
	fmt.Fprintf(&sb, "[独立只读验证] 你是独立验证者，不改任何文件。请基于下面的任务目标、真实代码改动与测试输出，独立判断是否达到可交付标准。\n\n")
	fmt.Fprintf(&sb, "## 任务目标\n%s\n\n", goal)
	fmt.Fprintf(&sb, "## 工作目录状态（%s%s）\n%s\n\n", vcwd, branchNote, gitSt)
	fmt.Fprintf(&sb, "## Diff 统计\n%s\n\n", diffStat)
	fmt.Fprintf(&sb, "## Diff 摘录（最多 24KB）\n%s\n", diffBody)
	if vcmd != "" {
		tail := strings.TrimRight(mvTailBytes(cmdOut, 4000), "\n")
		fmt.Fprintf(&sb, "\n## 确定性命令验证（%s，rc=%d）\n%s", vcmd, cmdRC, tail)
	}
	sb.WriteString("\n")
	if rubric != "" {
		fmt.Fprintf(&sb, "\n## 核查细则（Rubric，逐条判定 PASS/FAIL；任一条 FAIL 则首行必须为 VERDICT: FAIL）\n%s", rubric)
	}
	sb.WriteString("\n\n## 输出格式（严格遵守）\n第一行只能写 `VERDICT: PASS` 或 `VERDICT: FAIL`。\n随后用简洁要点给出判断依据；若为 FAIL，逐条指出必须修复的具体问题（带 文件:行号 或失败证据）。")
	return sb.String()
}

func (a *App) cmdVerify(args []string) int {
	if len(args) == 0 {
		a.errf("peer: verify 需要话题或分支名")
		return 1
	}
	topic := args[0]
	if err := mvCheckTopic(topic); err != nil {
		a.errf("peer: %s", err)
		return 1
	}
	args = args[1:]

	vcmd := ""
	doReview := false
	revAgent := ""
	rubric := ""
	model := ""
	fixMaxStr := "0"
	scope := store.DefaultScope()
	var protectPaths []string

	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--cmd":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			vcmd = v
		case "--protect":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			protectPaths = append(protectPaths, v)
		case "--review":
			doReview = true
			if i+1 < len(args) && !strings.HasPrefix(args[i+1], "--") {
				i++
				norm, ok := mvNormAgent(a, args[i])
				if !ok {
					return 1
				}
				revAgent = norm
			}
		case "--rubric":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			doReview = true
			rubric = v
		case "--model":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			model = v
		case "--fix":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			fixMaxStr = v
		case "--scope":
			v, ok := mvNeedVal(a, args, &i, args[i])
			if !ok {
				return 1
			}
			scope = v
		default:
			a.errf("peer: 未知参数：%s", args[i])
			return 1
		}
	}
	if err := mvCheckScope(scope); err != nil {
		a.errf("peer: %s", err)
		return 1
	}
	if !mvIsDigits(fixMaxStr) {
		a.errf("peer: --fix 必须是非负整数：%s", fixMaxStr)
		return 1
	}
	fixMax, _ := strconv.Atoi(fixMaxStr)
	if vcmd == "" && !doReview {
		doReview = true
	}
	if strings.HasPrefix(rubric, "@") {
		rfile := rubric[1:]
		b, err := os.ReadFile(rfile)
		if err != nil || !mvFileExists(rfile) {
			a.errf("peer: --rubric 文件不存在：%s", rfile)
			return 1
		}
		rubric = strings.TrimRight(string(b), "\n")
	}

	tdir := a.topicDir(topic)
	if !mvFileExists(filepath.Join(tdir, "meta")) {
		a.errf("peer: 话题不存在或尚未建成会话：%s", topic)
		return 1
	}
	if _, alive := store.LockAlive(tdir); alive {
		a.errf("peer: 话题 %s 还有轮次在跑，等它结束再验证", topic)
		return 1
	}

	vcwd, wtBase, wtBranch := "", "", ""
	if mvFileExists(filepath.Join(tdir, "worktree")) && store.WtGet(tdir, "cleaned") == "" {
		info := gitwt.ReadInfo(tdir)
		vcwd = info.Path
		wtBase = info.BaseSHA
		wtBranch = info.Branch
	} else {
		vcwd = store.MetaGet(tdir, "cwd")
	}
	if !mvCheckCWD(a, vcwd) {
		return 1
	}

	if doReview && revAgent == "" {
		for _, cand := range store.AgentOrder {
			if _, err := exec.LookPath(store.AgentCLI(cand)); err == nil {
				revAgent = cand
				break
			}
		}
		if revAgent == "" {
			a.errf("peer: 没有可用的 agent 命令行执行 --review")
			return 1
		}
	}
	if revAgent != "" {
		if err := adapter.CheckCLI(revAgent); err != nil {
			a.errf("peer: %s", err)
			return 1
		}
	}

	root := a.Cfg.RootTopicOf(topic)
	goalTxt := ""
	if mvFileExists(filepath.Join(tdir, "task")) {
		if b, err := os.ReadFile(filepath.Join(tdir, "task")); err == nil {
			goalTxt = strings.TrimRight(string(b), "\n")
		}
	} else if mvFileExists(filepath.Join(tdir, "state.json")) {
		if st := store.StateRead(tdir); st != nil {
			goalTxt = st.Goal
		}
	}

	attempt := 0
	passed := false
	lastReport := ""
	prevFailSig := ""
	for attempt <= fixMax {
		roundNo := attempt + 1
		cmdOK := true
		cmdRC := 0
		cmdOut := ""
		revOK := true
		revAns := ""
		vlog := filepath.Join(tdir, "verify.log")
		_ = os.WriteFile(vlog, nil, 0o644)

		if len(protectPaths) > 0 && mvIsGitRepo(vcwd) {
			pspec := strings.Join(protectPaths, ",")
			baseRef := wtBase
			if baseRef == "" {
				baseRef = "HEAD"
			}
			if hits, _ := gitwt.ProtectCheck(vcwd, baseRef, protectPaths); len(hits) > 0 {
				cmdOK = false
				cmdRC = 1
				cmdOut = fmt.Sprintf("受保护验收路径被修改（--protect %s），拒绝放行：\n%s", pspec, strings.Join(hits, "\n"))
				verifyAppendLog(vlog, fmt.Sprintf("=== [verify round %d] protect violation ===\n", roundNo))
				verifyAppendLog(vlog, cmdOut+"\n")
			}
		}

		if cmdOK && vcmd != "" {
			verifyAppendLog(vlog, fmt.Sprintf("=== [verify round %d] cmd: %s (cwd=%s) ===\n", roundNo, vcmd, vcwd))
			cmdOut, cmdRC = mvRunShellCommand(vcwd, vcmd, false)
			verifyAppendLog(vlog, cmdOut+"\n")
			if cmdRC != 0 {
				cmdOK = false
			}
		}

		if cmdOK && doReview {
			gitSt, diffStat, diffBody := gitwt.DiffForVerify(vcwd, wtBase)
			revPrompt := verifyReviewPrompt(topic, goalTxt, vcwd, wtBranch, gitSt, diffStat, diffBody, vcmd, cmdRC, cmdOut, rubric)
			rawRev := filepath.Join(tdir, "verify", fmt.Sprintf("r%d-%s.log", roundNo, revAgent))
			_ = os.MkdirAll(filepath.Join(tdir, "verify"), 0o755)
			lockDir := filepath.Join(tdir, "lock")
			if !store.TryMutex(lockDir, a.Stderr) {
				a.errf("peer: 无法获取话题 %s 的验证锁", topic)
				return 1
			}
			res, rerr := adapter.Run(adapter.RunOpts{
				Cfg:      a.Cfg,
				Agent:    revAgent,
				Session:  "",
				CWD:      vcwd,
				Prompt:   revPrompt,
				RawLog:   rawRev,
				LockDir:  lockDir,
				Readonly: true,
				Model:    model,
				Stderr:   a.Stderr,
			})
			if store.ReadTrim(filepath.Join(lockDir, "pid")) == strconv.Itoa(os.Getpid()) {
				_ = os.RemoveAll(lockDir)
			}
			rrc := res.ExitCode
			if rerr != nil && rrc == 0 {
				rrc = 1
			}
			if rrc == 0 && len(res.Answer) > 0 {
				revAns = res.Answer
				verifyAppendLog(vlog, fmt.Sprintf("\n=== [verify round %d] review (%s) ===\n%s\n", roundNo, revAgent, revAns))
				revOK = verifyVerdictPassRe.MatchString(revAns) && !verifyVerdictFailRe.MatchString(revAns)
			} else {
				revOK = false
				revAns = fmt.Sprintf("独立复核调用失败（rc=%d，日志：%s）", rrc, rawRev)
				verifyAppendLog(vlog, fmt.Sprintf("\n=== [verify round %d] review failed (rc=%d) ===\n", roundNo, rrc))
			}
		}

		if cmdOK && revOK {
			passed = true
			lastReport = fmt.Sprintf("PASS（第 %d 轮", roundNo)
			if vcmd != "" {
				lastReport += "，cmd=ok"
			}
			if doReview {
				lastReport += fmt.Sprintf("，review(%s)=PASS", revAgent)
			}
			lastReport += "）"
			if revAns != "" {
				lastReport += "\n" + revAns
			}
			break
		}

		if !cmdOK {
			lastReport = fmt.Sprintf("FAIL（第 %d 轮，命令失败 rc=%d）：\n%s", roundNo, cmdRC, mvTailBytes(cmdOut, 3000))
		} else {
			lastReport = fmt.Sprintf("FAIL（第 %d 轮，独立复核未通过）：\n%s", roundNo, revAns)
		}

		if attempt < fixMax {
			curFailSig := verifyFailSig(lastReport)
			if attempt >= 1 && prevFailSig != "" && curFailSig == prevFailSig {
				a.errf("[peer] 连续 2 轮出现相同失败，自动熔断停止 --fix 并交回人工")
				lastReport += "\n（连续 2 轮相同报错，已自动熔断停止回炉）"
				break
			}
			prevFailSig = curFailSig
			a.errf("[peer] 验证未通过（第 %d 轮），自动打回持久化会话 %s 修复（剩余 %d 轮）", roundNo, topic, fixMax-attempt)
			mvBoardAppend(a, root, "verify", topic, "verify", fmt.Sprintf("第 %d 轮未通过，打回 %s 修复", roundNo, topic))
			wtNote := ""
			if wtBranch != "" {
				wtNote = "并 commit 到分支 " + wtBranch
			}
			fixMsg := fmt.Sprintf("[验证未通过，请修复] 第 %d 轮验证失败，请在当前工作目录修复根因%s，不要绕过测试或放宽断言。\n\n%s", roundNo, wtNote, lastReport)
			rc := multiRunAsk(a, AskOpts{
				Topic:    topic,
				Scope:    scope,
				Wait:     true,
				Msg:      fixMsg,
				Readonly: false,
				Model:    "",
				Out:      io.Discard,
				Err:      a.Stderr,
			})
			if rc != 0 {
				lastReport += "\n（自动回炉调用失败）"
				break
			}
		}
		attempt++
	}

	if passed {
		_ = os.WriteFile(filepath.Join(tdir, "verified"), []byte(mvNowText()+"\n"), 0o644)
		_ = store.StateWrite(tdir, "verified", 0, "", lastReport)
		mvBoardAppend(a, root, "verify", topic, "verify", fmt.Sprintf("PASS %s：%s", topic, lastReport))
		a.errf("[peer] 验证通过：%s（日志：%s/verify.log）", topic, tdir)
		_, _ = io.WriteString(a.Stdout, lastReport+"\n")
		return 0
	}
	_ = store.StateWrite(tdir, "needs_you", 2, "", lastReport)
	mvBoardAppend(a, root, "verify", topic, "verify", fmt.Sprintf("FAIL %s：%s", topic, lastReport))
	a.errf("[peer] 验证未通过：%s（日志：%s/verify.log）", topic, tdir)
	_, _ = io.WriteString(a.Stdout, lastReport+"\n")
	return 2
}

// [INPUT]: 依赖 internal/board、internal/store、pkg/peercore/orchestrator、pkg/peercore/ratelimit、pkg/peercore/safety 与同包 discuss.go 的 mvDiscussCtx
// [OUTPUT]: 提供 mvDiscussCtx 的 runSync 同步栅栏轮次引擎、基于 peercore/orchestrator 的事件驱动 runAsync 引擎（含硬外墙与默认门禁核验）与 finish 汇总收尾器
// [POS]: internal/cmd 的多智能体协作运行时调度层，驱动多轮共识收敛、DAG 任务池自动解锁、信箱热唤醒与 AIMD 429 退避
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package cmd

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"github.com/exposir/agent-peer/internal/board"
	"github.com/exposir/agent-peer/internal/store"
	"github.com/exposir/agent-peer/pkg/peercore/orchestrator"
	"github.com/exposir/agent-peer/pkg/peercore/ratelimit"
	"github.com/exposir/agent-peer/pkg/peercore/safety"
	"io"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

func (c *mvDiscussCtx) runSync(contractSeq int, round1Prompts []string) mvDiscussRun {
	a := c.a
	var waveLines []string
	prevHead := contractSeq
	if st, err := board.GetStats(c.pdir, 0); err == nil {
		prevHead = st.Head
	}
	curHead := prevHead
	convergedRound := 0
	round := 1
	for round <= c.optRounds {
		t0 := time.Now()
		prompts := make([]string, c.k)
		if round > 1 {
			stats, serr := board.GetStats(c.pdir, contractSeq)
			if serr == nil && stats.Converged {
				if c.verifyCmd != "" {
					vout, vrc := mvRunShellCommand(c.cwd, c.verifyCmd, true)
					if vrc == 0 {
						mvBoardAppend(a, c.from, "discuss-verify", c.from, "verify", fmt.Sprintf("PASS（第 %d 轮后收敛验证通过）：%s", round-1, vout))
						convergedRound = round - 1
						a.errf("[peer] discuss 在第 %d 轮达成收敛并通过验证命令", convergedRound)
						break
					}
					mvBoardAppend(a, c.from, "discuss-verify", c.from, "verify", fmt.Sprintf("FAIL（第 %d 轮收敛未通过验证 rc=%d，继续第 %d 轮）：%s", round-1, vrc, round, vout))
				} else {
					convergedRound = round - 1
					a.errf("[peer] discuss 在第 %d 轮收到收敛信号，提前结束", convergedRound)
					break
				}
			}
			if serr == nil {
				curHead = stats.Head
			} else {
				curHead = prevHead
			}
			delta := mvBoardReadText(c.pdir, board.ReadOpts{Since: prevHead, Compact: true, MaxChars: 12000})
			taskSnap := mvTaskListCompactText(c.pdir)
			nextPrev := curHead
			for i := 0; i < c.k; i++ {
				prompts[i] = mvDiscussRoundN(round, c.optRounds, c.branches[i].name, c.branches[i].tag, prevHead, curHead, delta, taskSnap, c.optTimeout, c.verifyCmd)
			}
			prevHead = nextPrev
		} else {
			copy(prompts, round1Prompts)
		}

		a.errf("[peer] discuss 第 %d/%d 轮派出 %d 路并发...", round, c.optRounds, c.k)
		wrcs := make([]int, c.k)
		sem := make(chan struct{}, c.effParallel)
		var wg sync.WaitGroup
		stagger := mvStaggerSeconds("PEER_DISCUSS_STAGGER", 0.08)
		for i := 0; i < c.k; i++ {
			if c.sigCtx != nil && c.sigCtx.Err() != nil {
				break
			}
			i := i
			br := c.branches[i]
			agentArg := ""
			if !mvFileExists(filepath.Join(br.dir, "meta")) {
				agentArg = br.agent
			}
			wg.Add(1)
			go func() {
				defer wg.Done()
				if c.sigCtx != nil {
					select {
					case sem <- struct{}{}:
					case <-c.sigCtx.Done():
						wrcs[i] = 143
						return
					}
				} else {
					sem <- struct{}{}
				}
				defer func() { <-sem }()
				var ob, eb bytes.Buffer
				wa := mvWorkerApp(a, c.effParallel, &ob, &eb)
				wrcs[i] = multiRunAsk(wa, AskOpts{
					Ctx:                c.sigCtx,
					Topic:              br.name,
					Tag:                br.tag,
					Agent:              agentArg,
					Scope:              c.scope,
					CWD:                br.cwd,
					Wait:               true,
					Model:              br.model,
					Readonly:           br.readonly,
					Offline:            c.offline,
					StripSecrets:       c.stripSecrets,
					Msg:                prompts[i],
					AppendSystemPrompt: mvDiscussAutonomySystemPrompt,
					TimeoutSec:         c.optTimeout,
					Out:                &ob,
					Err:                &eb,
				})
			}()
			if i < c.k-1 {
				mvSleepStagger(stagger)
			}
		}
		wg.Wait()
		if c.sigCtx != nil && c.sigCtx.Err() != nil {
			break
		}
		if viol := safety.VerifyAndRestoreProtectedRefs(c.sigCtx, c.protectedSnap); len(viol) > 0 {
			mvBoardAppend(a, c.from, "discuss-guard", c.from, "verify", "FAIL（主分支防篡改已自动回滚）："+strings.Join(viol, "; "))
			a.errf("[peer] 硬外墙拦截并已回滚受保护分支：%s", strings.Join(viol, "; "))
		}
		for _, br := range c.branches {
			if br.useWorktree && !br.readonly {
				if changed, cerr := safety.ListChangedFiles(c.sigCtx, br.cwd, c.baseSHA); cerr == nil {
					if pviol := safety.CheckChangedFiles(changed, nil, a.Cfg.PeerHome); len(pviol) > 0 {
						mvBoardAppend(a, c.from, "discuss-guard", br.name, "verify", "FAIL（受保护路径拦截）："+strings.Join(pviol, ", "))
						a.errf("[peer] 硬外墙拦截 %s 修改受保护路径：%s", br.name, strings.Join(pviol, ", "))
					}
				}
			}
		}

		okCnt, failCnt := 0, 0
		for i := 0; i < c.k; i++ {
			if wrcs[i] == 0 {
				okCnt++
			} else {
				failCnt++
			}
		}
		dt := int(time.Since(t0).Seconds())
		postHead := 0
		if st, err := board.GetStats(c.pdir, 0); err == nil {
			postHead = st.Head
		}
		a.errf("[peer] discuss 第 %d/%d 轮完成：成功=%d/%d（失败=%d），耗时=%ds，看板 head=#%d", round, c.optRounds, okCnt, c.k, failCnt, dt, postHead)
		waveLines = append(waveLines, fmt.Sprintf("- Round %d/%d: 成功=%d/%d（失败=%d）, 耗时=%ds, 看板 head=#%d\n", round, c.optRounds, okCnt, c.k, failCnt, dt, postHead))
		round++
	}

	run := mvDiscussRun{
		waveLog:        strings.Join(waveLines, ""),
		convergedRound: convergedRound,
	}
	if c.verifyCmd != "" && convergedRound == 0 {
		vout, vrc := mvRunShellCommand(c.cwd, c.verifyCmd, true)
		run.finalVerifyOut = vout
		rcCopy := vrc
		run.finalVerifyRC = &rcCopy
		if vrc == 0 {
			mvBoardAppend(a, c.from, "discuss-verify", c.from, "verify", "FINAL PASS："+vout)
		} else {
			mvBoardAppend(a, c.from, "discuss-verify", c.from, "verify", fmt.Sprintf("FINAL FAIL (rc=%d)：%s", vrc, vout))
		}
	}
	return run
}

type peerDiscussBackend struct {
	c         *mvDiscussCtx
	byID      map[string]mvDiscBranch
	mu        sync.Mutex
	waveLines []string
}

func (b *peerDiscussBackend) Snapshot(_ context.Context) (orchestrator.BoardSnapshot, error) {
	st, err := board.GetStats(b.c.pdir, b.c.contractSeq)
	if err != nil {
		return orchestrator.BoardSnapshot{}, err
	}
	return orchestrator.BoardSnapshot{
		HeadSeq:      st.Head,
		OpenTasks:    st.Tasks["open"],
		ClaimedTasks: st.Tasks["claimed"],
		DoneTasks:    st.Tasks["proved"],
		FailedTasks:  st.Tasks["refuted"],
		Converged:    st.Converged,
	}, nil
}

func (b *peerDiscussBackend) FailUnsatisfiable(_ context.Context) (int, error) {
	return board.FailUnsatisfiableTasks(b.c.pdir, b.c.from)
}

func (b *peerDiscussBackend) ClaimTask(_ context.Context, w orchestrator.WorkerSpec) (*orchestrator.TaskItem, bool, error) {
	t, err := board.TaskClaimFor(b.c.pdir, w.ID, w.Tag, b.c.from, nil)
	if err != nil {
		if errors.Is(err, board.ErrConflict) {
			return nil, false, nil
		}
		return nil, false, err
	}
	return &orchestrator.TaskItem{
		ID:        t.ID,
		Title:     t.Title,
		Body:      t.Body,
		Status:    t.Status,
		Owner:     t.Owner,
		Assignee:  t.Assignee,
		DependsOn: t.DependsOn,
	}, true, nil
}

func (b *peerDiscussBackend) PopUnreadMail(_ context.Context, w orchestrator.WorkerSpec, sinceSeq int) ([]orchestrator.MailItem, int, error) {
	posts, nextSeq, err := board.ReadUnreadReplies(b.c.pdir, w.ID, w.Tag, sinceSeq)
	if err != nil || len(posts) == 0 {
		return nil, nextSeq, err
	}
	out := make([]orchestrator.MailItem, 0, len(posts))
	for _, p := range posts {
		replyTo := 0
		if p.ReplyTo != nil {
			replyTo = *p.ReplyTo
		}
		out = append(out, orchestrator.MailItem{
			Seq:     p.Seq,
			From:    p.Author,
			To:      w.ID,
			ReplyTo: replyTo,
			Kind:    p.Kind,
			Body:    p.Body,
		})
	}
	return out, nextSeq, nil
}

func (b *peerDiscussBackend) ExecuteTurn(ctx context.Context, req orchestrator.TurnRequest) orchestrator.TurnOutcome {
	br := b.byID[req.Worker.ID]
	hasSession := mvFileExists(filepath.Join(br.dir, "meta"))
	delta := mvBoardReadText(b.c.pdir, board.ReadOpts{Since: req.PrevSeq, Compact: true, MaxChars: 12000})
	taskSnap := mvTaskListCompactText(b.c.pdir)
	remaining := b.c.optTimeout
	if req.Remaining > 0 {
		if rem := int(req.Remaining.Seconds()); rem < remaining {
			remaining = rem
		}
	}
	if remaining < 1 {
		remaining = 1
	}

	var prompt string
	nodeVerify := br.verifyCmd
	if nodeVerify == "" {
		nodeVerify = b.c.verifyCmd
	}
	switch req.Trigger {
	case orchestrator.TriggerTask:
		bt := board.Task{}
		var upstreamCtx string
		if req.Task != nil {
			bt = board.Task{ID: req.Task.ID, Title: req.Task.Title, Body: req.Task.Body, Status: req.Task.Status, Owner: req.Task.Owner, Assignee: req.Task.Assignee, DependsOn: req.Task.DependsOn}
			upstreamCtx = mvBuildUpstreamContext(b.c, req.Task.DependsOn)
		}
		prompt = mvDiscussAsyncPromptText(req.TurnIndex, req.MaxTurns, hasSession, b.c.from, br.name, br.tag, br.role, b.c.preamble, b.c.k, bt, upstreamCtx, req.PrevSeq, req.Snapshot.HeadSeq, delta, taskSnap, br.wtNote, remaining, nodeVerify)
	case orchestrator.TriggerMail:
		prompt = mvDiscussMailPromptText(req.TurnIndex, req.MaxTurns, hasSession, b.c.from, br.name, br.tag, br.role, b.c.preamble, req.Mail, delta, taskSnap, br.wtNote, remaining, nodeVerify)
	case orchestrator.TriggerLeadSynthesis:
		prompt = mvDiscussLeadSynthPromptText(req.TurnIndex, req.MaxTurns, hasSession, b.c.from, br.name, br.tag, b.c.preamble, b.c.steerNote, req.Mail, delta, taskSnap, remaining, nodeVerify)
	}

	agentArg := ""
	if !hasSession {
		agentArg = br.agent
	}
	var askOb, askEb bytes.Buffer
	wa := mvWorkerApp(b.c.a, b.c.effParallel, &askOb, &askEb)
	t0 := time.Now()
	rc := multiRunAsk(wa, AskOpts{
		Ctx:                ctx,
		Topic:              br.name,
		Tag:                br.tag,
		Agent:              agentArg,
		Scope:              b.c.scope,
		CWD:                br.cwd,
		Wait:               true,
		Model:              br.model,
		Readonly:           br.readonly,
		Offline:            b.c.offline,
		StripSecrets:       b.c.stripSecrets,
		Msg:                prompt,
		AppendSystemPrompt: mvDiscussAutonomySystemPrompt,
		TimeoutSec:         remaining,
		Out:                &askOb,
		Err:                &askEb,
	})
	outText := strings.TrimSpace(askOb.String())
	if outText == "" {
		outText = strings.TrimSpace(askEb.String())
	}
	// Outer-wall check for non-task turns (e.g. TriggerMail) on writable worktrees.
	if req.Task == nil && br.useWorktree && !br.readonly {
		eval := safety.EvaluateTurn(ctx, safety.EvalOpts{
			WorkDir:       br.cwd,
			BaseSHA:       b.c.baseSHA,
			Readonly:      false,
			ProtectedSnap: b.c.protectedSnap,
			HomeDir:       b.c.a.Cfg.PeerHome,
			StripSecrets:  b.c.stripSecrets,
		})
		if !eval.Passed {
			mvBoardAppend(b.c.a, b.c.from, "discuss-guard", br.name, "verify", "FAIL（硬外墙拦截）："+eval.Output)
		}
	}
	return orchestrator.TurnOutcome{
		ExitCode:    rc,
		RateLimited: rc == 4,
		Output:      outText,
		Duration:    time.Since(t0),
	}
}

func (b *peerDiscussBackend) OnTaskTurnFinished(ctx context.Context, w orchestrator.WorkerSpec, task *orchestrator.TaskItem, outcome orchestrator.TurnOutcome, willRetry bool) error {
	if task == nil || willRetry {
		return nil
	}
	cur, _, _, err := board.TaskShow(b.c.pdir, task.ID)
	if err != nil {
		return nil
	}
	br, hasBr := b.byID[w.ID]
	verifyCWD := b.c.cwd
	if hasBr && br.cwd != "" {
		verifyCWD = br.cwd
	}
	// Outer-wall enforcement: always verify protected branch snapshot, protected paths,
	// and auto-detected test gate for writable worktree turns (even if worker self-proved).
	// Preserve already split/refuted tasks from being regressed back to open.
	if hasBr && br.useWorktree && !br.readonly {
		autoVerify := b.c.autoVerify || safety.IsVerifyAuto(br.verifyCmd)
		evalVerifyCmd := ""
		if safety.IsVerifyOptOut(br.verifyCmd) {
			autoVerify = false
		} else if br.verifyCmd != "" && !safety.IsVerifyAuto(br.verifyCmd) {
			// Explicit verify command is enforced atomically inside board.TaskUpdate; avoid double run.
			autoVerify = false
		}
		eval := safety.EvaluateTurn(ctx, safety.EvalOpts{
			WorkDir:       br.cwd,
			BaseSHA:       b.c.baseSHA,
			Readonly:      false,
			VerifyCmd:     evalVerifyCmd,
			AutoVerify:    autoVerify,
			ProtectedSnap: b.c.protectedSnap,
			HomeDir:       b.c.a.Cfg.PeerHome,
			StripSecrets:  b.c.stripSecrets,
		})
		if !eval.Passed {
			if len(eval.BranchViolations) > 0 || len(eval.PathViolations) > 0 {
				msg := "硬外墙拦截：" + eval.Output
				mvBoardAppend(b.c.a, b.c.from, "discuss-guard", br.name, "verify", "FAIL（"+msg+"）")
				if cur.Status == "claimed" || cur.Status == "proved" {
					_, _ = board.TaskUpdate(b.c.pdir, task.ID, "refuted", w.ID, msg, b.c.from, verifyCWD)
				}
				return nil
			}
			msg := "自动验收失败：" + eval.Output
			mvBoardAppend(b.c.a, b.c.from, "discuss-verify", br.name, "verify", "FAIL（"+msg+"）")
			if cur.Status == "claimed" || cur.Status == "proved" {
				_, _ = board.TaskUpdate(b.c.pdir, task.ID, "open", "", msg, b.c.from, verifyCWD)
			}
			return nil
		}
		if eval.AutoDetected && eval.EffectiveCmd != "" {
			mvBoardAppend(b.c.a, b.c.from, "discuss-verify", br.name, "verify", fmt.Sprintf("PASS（自动门禁 %s）：%s", eval.EffectiveCmd, mvCapRunes(eval.Output, 400)))
		}
	}

	if cur.Status != "claimed" || cur.Owner != w.ID {
		return nil
	}
	outText := strings.TrimSpace(outcome.Output)
	if len([]rune(outText)) > 3000 {
		outText = string([]rune(outText)[:3000]) + "…"
	}
	if outcome.ExitCode == 0 {
		if outText == "" {
			outText = "（本轮无输出）"
		}
		if _, uerr := board.TaskUpdate(b.c.pdir, task.ID, "proved", w.ID, outText, b.c.from, verifyCWD); uerr != nil {
			if errors.Is(uerr, board.ErrConflict) {
				return nil
			}
			_, _ = board.TaskUpdate(b.c.pdir, task.ID, "open", "", "自动记录：本轮未能完成（"+uerr.Error()+"）", b.c.from, verifyCWD)
		}
	} else {
		if outText == "" {
			outText = fmt.Sprintf("调用失败 rc=%d", outcome.ExitCode)
		} else {
			outText = fmt.Sprintf("调用失败 rc=%d：%s", outcome.ExitCode, outText)
		}
		_, _ = board.TaskUpdate(b.c.pdir, task.ID, "open", "", outText, b.c.from, verifyCWD)
	}
	return nil
}

func (b *peerDiscussBackend) OnEvent(ev orchestrator.Event) {
	b.mu.Lock()
	defer b.mu.Unlock()
	switch ev.Kind {
	case "turn.done":
		dt := int(ev.Duration.Seconds())
		if ev.TaskID > 0 {
			b.waveLines = append(b.waveLines, fmt.Sprintf("- Async %s T#%d (%s): rc=%d, 耗时=%ds\n", ev.WorkerID, ev.TaskID, ev.Trigger, ev.ExitCode, dt))
		} else {
			b.waveLines = append(b.waveLines, fmt.Sprintf("- Async %s (%s): rc=%d, 耗时=%ds\n", ev.WorkerID, ev.Trigger, ev.ExitCode, dt))
		}
	case "mail.wakeup":
		b.waveLines = append(b.waveLines, fmt.Sprintf("- Wakeup %s: %s\n", ev.WorkerID, ev.Detail))
	case "ratelimit.backoff":
		b.waveLines = append(b.waveLines, fmt.Sprintf("- Backoff %s: %s\n", ev.WorkerID, ev.Detail))
	case "lead.quiesced":
		b.waveLines = append(b.waveLines, fmt.Sprintf("- LeadSynthesis %s: %s\n", ev.WorkerID, ev.Detail))
	}
}

func mvDiscussMailPromptText(iter, rounds int, hasSession bool, from, b, tag, role, preamble string, mail []orchestrator.MailItem, delta, taskSnap, wtNote string, remaining int, verifyCmd string) string {
	var sb strings.Builder
	fmt.Fprintf(&sb, "[多路黑板协作 · 信箱热唤醒 第 %d/%d 轮] 你是持久化成员 %s（%s），收到其他成员的直接回复或点名（主话题：%s）。\n\n", iter, rounds, b, tag, from)
	if !hasSession {
		fmt.Fprintf(&sb, "## 目标\n\n%s\n\n", preamble)
		fmt.Fprintf(&sb, "## 任务切面（%s）\n\n%s\n\n", tag, role)
	}
	sb.WriteString("## 触发唤醒的未读消息\n\n")
	for _, m := range mail {
		fmt.Fprintf(&sb, "- #%d [%s] %s (re:#%d): %s\n", m.Seq, m.Kind, m.From, m.ReplyTo, strings.TrimSpace(m.Body))
	}
	if !hasSession {
		sb.WriteString("\n## 可用工具与物理边界\n\n")
		sb.WriteString(mvDiscussToolBlock(wtNote, tag, remaining, verifyCmd))
		sb.WriteString("- 若需回应请用 `peer post --reply-to <seq>`；若仅为确认无需对方再回复请使用 `--kind ack`。\n\n")
	} else {
		fmt.Fprintf(&sb, "\n继续沿用当前持久化会话回应（本轮硬超时 %d 秒）；需回应请用 `peer post --reply-to <seq>`，仅确认请用 `--kind ack`。\n\n", remaining)
	}
	fmt.Fprintf(&sb, "## 最新看板动态\n\n%s\n\n## 当前任务池\n\n%s\n", delta, taskSnap)
	return sb.String()
}

func mvDiscussLeadSynthPromptText(iter, rounds int, hasSession bool, from, b, tag, preamble, steerNote string, mail []orchestrator.MailItem, delta, taskSnap string, remaining int, verifyCmd string) string {
	var sb strings.Builder
	fmt.Fprintf(&sb, "[多路黑板协作 · 组长静默收敛合成 第 %d/%d 轮] 你是组长 %s（%s），所有成员与共享任务已静默收敛（主话题：%s）。\n\n", iter, rounds, b, tag, from)
	if !hasSession {
		fmt.Fprintf(&sb, "## 目标\n\n%s\n\n", preamble)
	}
	if strings.TrimSpace(steerNote) != "" {
		fmt.Fprintf(&sb, "## 本波追问续波指令\n\n%s\n\n", strings.TrimSpace(steerNote))
	}
	if len(mail) > 0 {
		sb.WriteString("## 未读成员汇报\n\n")
		for _, m := range mail {
			fmt.Fprintf(&sb, "- #%d [%s] %s: %s\n", m.Seq, m.Kind, m.From, strings.TrimSpace(m.Body))
		}
		sb.WriteString("\n")
	}
	fmt.Fprintf(&sb, "## 最新看板动态\n\n%s\n\n## 当前任务池\n\n%s\n", delta, taskSnap)
	sb.WriteString("\n请基于全部已核验结论输出最终收敛汇总，并发布 `peer post --kind converge`；剩余时限约 ")
	fmt.Fprintf(&sb, "%ds。", remaining)
	if verifyCmd != "" {
		fmt.Fprintf(&sb, " 门禁命令：%s", verifyCmd)
	}
	sb.WriteString("\n")
	return sb.String()
}

func (c *mvDiscussCtx) runAsync() mvDiscussRun {
	a := c.a
	mode := c.mode
	if mode == "" {
		mode = orchestrator.ModeSwarm
	}
	// Resolve lead marker consistently before seeding so non-zero-index @lead is never seeded a worker task.
	if mode == orchestrator.ModeTeam {
		hasLead := false
		for _, br := range c.branches {
			if br.isLead {
				hasLead = true
				break
			}
		}
		if !hasLead {
			for i := range c.branches {
				if strings.EqualFold(c.branches[i].tag, "lead") {
					c.branches[i].isLead = true
					hasLead = true
					break
				}
			}
			if !hasLead && len(c.branches) > 0 {
				c.branches[0].isLead = true
			}
		}
	}
	if err := mvSeedDiscussTasks(c); err != nil {
		a.errf("peer: %v", err)
		return mvDiscussRun{waveLog: fmt.Sprintf("- Async 播种失败：%v\n", err)}
	}
	sigCtx := c.sigCtx
	if sigCtx == nil {
		sigCtx = context.Background()
	}
	start := time.Now()
	deadline := c.asyncDeadline
	if deadline.IsZero() {
		totalRounds := c.optRounds
		if totalRounds < 1 {
			totalRounds = 1
		}
		deadline = start.Add(time.Duration(c.optTimeout) * time.Duration(totalRounds) * time.Second)
	}
	minRemain := c.minAsyncRemain
	if minRemain <= 0 {
		minRemain = 15 * time.Second
		if half := time.Duration(c.optTimeout/2) * time.Second; half > 0 && half < minRemain {
			minRemain = half
		}
	}

	byID := make(map[string]mvDiscBranch, len(c.branches))
	workers := make([]orchestrator.WorkerSpec, 0, len(c.branches))
	for _, br := range c.branches {
		byID[br.name] = br
		workers = append(workers, orchestrator.WorkerSpec{
			ID:       br.name,
			Tag:      br.tag,
			Role:     br.role,
			IsLead:   mode == orchestrator.ModeTeam && br.isLead,
			MaxTurns: c.optRounds,
		})
	}

	staggerSec := mvStaggerSeconds("PEER_DISCUSS_STAGGER", 0.08)
	spacing := time.Duration(staggerSec * float64(time.Second))
	if spacing <= 0 {
		spacing = -1
	}
	backend := &peerDiscussBackend{c: c, byID: byID}
	eng := orchestrator.NewEngine(orchestrator.Config{
		Mode:              mode,
		MaxTurnsPerWorker: c.optRounds,
		EnableMailWakeup:  true,
		Deadline:          deadline,
		MinRemaining:      minRemain,
		PollInterval:      250 * time.Millisecond,
		RateLimit: ratelimit.Config{
			MaxGlobal:     c.effParallel,
			BurstLimit:    max(4, c.effParallel),
			LaunchSpacing: spacing,
			BaseBackoff:   2 * time.Second,
			MaxRetries:    3,
		},
	}, workers, backend)

	orchRes := eng.Run(sigCtx)

	backend.mu.Lock()
	waveLog := strings.Join(backend.waveLines, "")
	backend.mu.Unlock()

	run := mvDiscussRun{waveLog: waveLog}
	converged := orchRes.Converged
	if st, err := board.GetStats(c.pdir, c.contractSeq); err == nil && st.Converged {
		converged = true
	}
	if converged {
		if c.verifyCmd != "" {
			vout, vrc := mvRunShellCommand(c.cwd, c.verifyCmd, true)
			if vrc == 0 {
				mvBoardAppend(a, c.from, "discuss-verify", c.from, "verify", "PASS（异步任务池收敛验证通过）："+vout)
				run.convergedLabel = "异步任务池"
			} else {
				mvBoardAppend(a, c.from, "discuss-verify", c.from, "verify", fmt.Sprintf("FAIL（异步收敛未通过验证 rc=%d）：%s", vrc, vout))
				run.finalVerifyOut = vout
				rcCopy := vrc
				run.finalVerifyRC = &rcCopy
			}
		} else {
			run.convergedLabel = "异步任务池"
		}
	} else if c.verifyCmd != "" {
		vout, vrc := mvRunShellCommand(c.cwd, c.verifyCmd, true)
		run.finalVerifyOut = vout
		rcCopy := vrc
		run.finalVerifyRC = &rcCopy
		if vrc == 0 {
			mvBoardAppend(a, c.from, "discuss-verify", c.from, "verify", "FINAL PASS："+vout)
		} else {
			mvBoardAppend(a, c.from, "discuss-verify", c.from, "verify", fmt.Sprintf("FINAL FAIL (rc=%d)：%s", vrc, vout))
		}
	}
	return run
}

func (c *mvDiscussCtx) finish(run mvDiscussRun) int {
	a := c.a
	finalStats := "{}"
	if st, err := board.GetStats(c.pdir, 0); err == nil {
		finalStats = mvStatsJSON(st)
	}
	base := filepath.Join(c.pdir, "discuss-"+mvTimestampCompact())
	reportFile := base + ".md"
	repI := 1
	for mvFileExists(reportFile) {
		repI++
		reportFile = fmt.Sprintf("%s-%d.md", base, repI)
	}
	var sb strings.Builder
	fmt.Fprintf(&sb, "# Discuss 汇总：主话题=%s（%d 路 × 最多 %d 轮）\n", c.from, c.k, c.optRounds)
	fmt.Fprintf(&sb, "汇总文件：%s\n", reportFile)
	fmt.Fprintf(&sb, "共享黑板：%s/board.db\n", c.pdir)
	fmt.Fprintf(&sb, "统计信息：%s\n", finalStats)
	if run.convergedRound > 0 {
		fmt.Fprintf(&sb, "提前收敛：第 %d 轮\n", run.convergedRound)
	} else if run.convergedLabel != "" {
		fmt.Fprintf(&sb, "提前收敛：%s\n", run.convergedLabel)
	}
	sb.WriteString("\n## 波次遥测\n")
	sb.WriteString(run.waveLog)
	sb.WriteString("\n## 任务池总览\n")
	sb.WriteString(mvTaskListText(c.pdir))
	sb.WriteString("\n## 关键看板帖子（converge / synthesis / decision / verify / finding / lemma / risk / counterexample / critique）\n")
	sb.WriteString(mvBoardReadText(c.pdir, board.ReadOpts{Kind: "converge,synthesis,decision,verify,finding,lemma,risk,counterexample,critique"}))
	sb.WriteString("\n## 全量看板紧凑索引\n")
	sb.WriteString(mvBoardReadText(c.pdir, board.ReadOpts{Compact: true}))
	if run.finalVerifyRC != nil {
		fmt.Fprintf(&sb, "\n## 最终验证命令（rc=%d）\n", *run.finalVerifyRC)
		sb.WriteString(run.finalVerifyOut)
		sb.WriteString("\n")
	}
	reportContent := sb.String()
	mvWriteFile(reportFile, reportContent)
	_ = store.StateWrite(c.pdir, "waiting", 0, c.preamble, fmt.Sprintf("discuss 完成：%d 路，报告 %s", c.k, reportFile))
	a.errf("[peer] discuss 完成：主话题=%s 汇总=%s 看板=%s/board.db", c.from, reportFile, c.pdir)
	_, _ = io.WriteString(a.Stdout, mvHeadN(reportContent, 80))
	return 0
}

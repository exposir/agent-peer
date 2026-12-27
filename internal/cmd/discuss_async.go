// [INPUT]: 依赖 internal/board、internal/store、pkg/peercore/orchestrator、pkg/peercore/ratelimit 与同包 discuss.go 的 mvDiscussCtx
// [OUTPUT]: 提供 mvDiscussCtx 的 runSync 同步栅栏轮次引擎、基于 peercore/orchestrator 的事件驱动 runAsync 引擎与 finish 汇总收尾器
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
			taskSnap := mvTaskListText(c.pdir)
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
					Agent:              agentArg,
					Scope:              c.scope,
					CWD:                br.cwd,
					Wait:               true,
					Model:              c.model,
					Readonly:           c.readonly,
					Offline:            c.offline,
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
	st, err := board.GetStats(b.c.pdir, 0)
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
	t, err := board.TaskClaim(b.c.pdir, w.ID, b.c.from, nil)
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
	delta := mvBoardReadText(b.c.pdir, board.ReadOpts{Since: req.PrevSeq, Compact: true, MaxChars: 12000})
	taskSnap := mvTaskListText(b.c.pdir)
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
	switch req.Trigger {
	case orchestrator.TriggerTask:
		bt := board.Task{}
		if req.Task != nil {
			bt = board.Task{ID: req.Task.ID, Title: req.Task.Title, Body: req.Task.Body, Status: req.Task.Status, Owner: req.Task.Owner, DependsOn: req.Task.DependsOn}
		}
		prompt = mvDiscussAsyncPromptText(req.TurnIndex, req.MaxTurns, b.c.from, br.name, br.tag, br.role, b.c.preamble, b.c.k, bt, req.PrevSeq, req.Snapshot.HeadSeq, delta, taskSnap, br.wtNote, remaining, b.c.verifyCmd)
	case orchestrator.TriggerMail:
		prompt = mvDiscussMailPromptText(req.TurnIndex, req.MaxTurns, b.c.from, br.name, br.tag, br.role, b.c.preamble, req.Mail, delta, taskSnap, br.wtNote, remaining, b.c.verifyCmd)
	case orchestrator.TriggerLeadSynthesis:
		prompt = mvDiscussLeadSynthPromptText(req.TurnIndex, req.MaxTurns, b.c.from, br.name, br.tag, b.c.preamble, req.Mail, delta, taskSnap, remaining, b.c.verifyCmd)
	}

	agentArg := ""
	if !mvFileExists(filepath.Join(br.dir, "meta")) {
		agentArg = br.agent
	}
	var askOb, askEb bytes.Buffer
	wa := mvWorkerApp(b.c.a, b.c.effParallel, &askOb, &askEb)
	t0 := time.Now()
	rc := multiRunAsk(wa, AskOpts{
		Ctx:                ctx,
		Topic:              br.name,
		Agent:              agentArg,
		Scope:              b.c.scope,
		CWD:                br.cwd,
		Wait:               true,
		Model:              b.c.model,
		Readonly:           b.c.readonly,
		Offline:            b.c.offline,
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
	return orchestrator.TurnOutcome{
		ExitCode:    rc,
		RateLimited: rc == 4,
		Output:      outText,
		Duration:    time.Since(t0),
	}
}

func (b *peerDiscussBackend) OnTaskTurnFinished(_ context.Context, w orchestrator.WorkerSpec, task *orchestrator.TaskItem, outcome orchestrator.TurnOutcome, willRetry bool) error {
	if task == nil || willRetry {
		return nil
	}
	cur, _, _, err := board.TaskShow(b.c.pdir, task.ID)
	if err != nil || cur.Status != "claimed" {
		return nil
	}
	outText := strings.TrimSpace(outcome.Output)
	if len([]rune(outText)) > 1000 {
		outText = string([]rune(outText)[:1000]) + "…"
	}
	if outcome.ExitCode == 0 {
		if outText == "" {
			outText = "（本轮无输出）"
		}
		if _, uerr := board.TaskUpdate(b.c.pdir, task.ID, "proved", w.ID, outText, b.c.from, b.c.cwd); uerr != nil {
			_, _ = board.TaskUpdate(b.c.pdir, task.ID, "open", "", "自动记录：本轮未能完成（"+uerr.Error()+"）", b.c.from, b.c.cwd)
		}
	} else {
		if outText == "" {
			outText = fmt.Sprintf("调用失败 rc=%d", outcome.ExitCode)
		} else {
			outText = fmt.Sprintf("调用失败 rc=%d：%s", outcome.ExitCode, outText)
		}
		_, _ = board.TaskUpdate(b.c.pdir, task.ID, "open", "", outText, b.c.from, b.c.cwd)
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

func mvDiscussMailPromptText(iter, rounds int, from, b, tag, role, preamble string, mail []orchestrator.MailItem, delta, taskSnap, wtNote string, remaining int, verifyCmd string) string {
	var sb strings.Builder
	fmt.Fprintf(&sb, "[多路黑板协作 · 信箱热唤醒 第 %d/%d 轮] 你是持久化成员 %s（%s），收到其他成员的直接回复或点名（主话题：%s）。\n\n", iter, rounds, b, tag, from)
	fmt.Fprintf(&sb, "## 目标\n\n%s\n\n", preamble)
	fmt.Fprintf(&sb, "## 你的角色（%s）\n\n%s\n\n", tag, role)
	sb.WriteString("## 触发唤醒的未读消息\n\n")
	for _, m := range mail {
		fmt.Fprintf(&sb, "- #%d [%s] %s (re:#%d): %s\n", m.Seq, m.Kind, m.From, m.ReplyTo, strings.TrimSpace(m.Body))
	}
	sb.WriteString("\n## 可用工具与物理边界\n\n")
	sb.WriteString(mvDiscussToolBlock(wtNote, tag, remaining, verifyCmd))
	sb.WriteString("- 若需回应请用 `peer post --reply-to <seq>`；若仅为确认无需对方再回复请使用 `--kind ack`。\n\n")
	fmt.Fprintf(&sb, "## 最新看板动态\n\n%s\n\n## 当前任务池\n\n%s\n", delta, taskSnap)
	return sb.String()
}

func mvDiscussLeadSynthPromptText(iter, rounds int, from, b, tag, preamble string, mail []orchestrator.MailItem, delta, taskSnap string, remaining int, verifyCmd string) string {
	var sb strings.Builder
	fmt.Fprintf(&sb, "[多路黑板协作 · 组长静默收敛合成 第 %d/%d 轮] 你是组长 %s（%s），所有成员与共享任务已静默收敛（主话题：%s）。\n\n", iter, rounds, b, tag, from)
	fmt.Fprintf(&sb, "## 目标\n\n%s\n\n", preamble)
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
	// Seed one open task per non-lead role when the shared pool has no open work yet.
	if _, tasks, err := board.TaskList(c.pdir, "open", nil, ""); err == nil && len(tasks) == 0 {
		for i, br := range c.branches {
			if mode == orchestrator.ModeTeam && i == 0 {
				continue
			}
			_, _ = board.TaskAdd(c.pdir, br.tag, br.role, nil, "", "", store.PeerFrom(), c.from, false)
		}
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
	leadAssigned := false
	for i, br := range c.branches {
		byID[br.name] = br
		isLead := false
		if mode == orchestrator.ModeTeam {
			if strings.EqualFold(br.tag, "lead") && !leadAssigned {
				isLead = true
				leadAssigned = true
			} else if i == 0 && !leadAssigned {
				// Fallback to first branch if no explicit @lead tag exists.
				hasExplicitLead := false
				for _, cand := range c.branches {
					if strings.EqualFold(cand.tag, "lead") {
						hasExplicitLead = true
						break
					}
				}
				if !hasExplicitLead {
					isLead = true
					leadAssigned = true
				}
			}
		}
		workers = append(workers, orchestrator.WorkerSpec{
			ID:       br.name,
			Tag:      br.tag,
			Role:     br.role,
			IsLead:   isLead,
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
		PollInterval:      40 * time.Millisecond,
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
	if st, err := board.GetStats(c.pdir, 0); err == nil && st.Converged {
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

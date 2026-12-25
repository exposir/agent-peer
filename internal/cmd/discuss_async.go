// [INPUT]: 依赖 internal/board 任务池与统计接口、internal/gitwt 与同包 discuss.go 的 mvDiscussCtx
// [OUTPUT]: 提供 mvDiscussCtx 的 runSync 同步栅栏轮次引擎、runAsync 任务池抢单引擎（worker Wait=true 排队）与 finish 汇总收尾器
// [POS]: internal/cmd 的多智能体协作运行时调度层，驱动多轮共识收敛与 DAG 任务池动态认领执行
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package cmd

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"github.com/exposir/agent-peer/internal/board"
	"github.com/exposir/agent-peer/internal/store"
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
					Ctx:        c.sigCtx,
					Topic:      br.name,
					Agent:      agentArg,
					Scope:      c.scope,
					CWD:        br.cwd,
					Wait:       true,
					Model:      c.model,
					Readonly:   c.readonly,
					Offline:    c.offline,
					Msg:        prompts[i],
					TimeoutSec: c.optTimeout,
					Out:        &ob,
					Err:        &eb,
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

func (c *mvDiscussCtx) runAsync() mvDiscussRun {
	a := c.a
	// Seed one open task per role when the shared pool has no open work yet.
	if _, tasks, err := board.TaskList(c.pdir, "open", nil, ""); err == nil && len(tasks) == 0 {
		for _, br := range c.branches {
			_, _ = board.TaskAdd(c.pdir, br.tag, br.role, nil, "", "", store.PeerFrom(), c.from, false)
		}
	}
	initialHead := 0
	if st, err := board.GetStats(c.pdir, 0); err == nil {
		initialHead = st.Head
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
	var mu sync.Mutex
	var claimMu sync.Mutex
	activeWorkers := 0
	var waveLines []string
	sem := make(chan struct{}, c.effParallel)
	var wg sync.WaitGroup
	stagger := mvStaggerSeconds("PEER_DISCUSS_STAGGER", 0.08)
	for i := range c.branches {
		if sigCtx.Err() != nil {
			break
		}
		i := i
		br := c.branches[i]
		wg.Add(1)
		go func() {
			defer wg.Done()
			lastHead := initialHead
			var wa *App
			iter := 0
			for iter < c.optRounds {
				if sigCtx.Err() != nil || time.Until(deadline) < minRemain {
					break
				}
				select {
				case sem <- struct{}{}:
				case <-sigCtx.Done():
					return
				}
				if sigCtx.Err() != nil || time.Until(deadline) < minRemain {
					<-sem
					break
				}
				// Serialize claim + activeWorkers bookkeeping so idle workers never exit
				// prematurely while active peers may still `task split` new subtasks.
				claimMu.Lock()
				task, claimErr := board.TaskClaim(c.pdir, br.name, c.from, nil)
				if claimErr == nil {
					activeWorkers++
					claimMu.Unlock()
				} else {
					busy := activeWorkers
					claimMu.Unlock()
					<-sem
					if errors.Is(claimErr, board.ErrConflict) && busy > 0 && time.Until(deadline) >= minRemain {
						select {
						case <-sigCtx.Done():
							return
						case <-time.After(50 * time.Millisecond):
						}
						continue
					}
					break
				}
				curHead := lastHead
				if st, err := board.GetStats(c.pdir, 0); err == nil {
					curHead = st.Head
				}
				delta := mvBoardReadText(c.pdir, board.ReadOpts{Since: lastHead, Compact: true, MaxChars: 12000})
				prevHead := lastHead
				lastHead = curHead
				taskSnap := mvTaskListText(c.pdir)
				remaining := c.optTimeout
				if rem := int(time.Until(deadline).Seconds()); rem < remaining {
					remaining = rem
				}
				if remaining < 1 {
					remaining = 1
				}
				prompt := mvDiscussAsyncPromptText(iter+1, c.optRounds, c.from, br.name, br.tag, br.role, c.preamble, c.k, task, prevHead, curHead, delta, taskSnap, br.wtNote, remaining, c.verifyCmd)
				agentArg := ""
				if !mvFileExists(filepath.Join(br.dir, "meta")) {
					agentArg = br.agent
				}
				if wa == nil {
					wa = mvWorkerApp(a, c.effParallel, io.Discard, io.Discard)
				}
				tAsk := time.Now()
				var askOb, askEb bytes.Buffer
				wa.Stdout = &askOb
				wa.Stderr = &askEb
				rc := multiRunAsk(wa, AskOpts{
					Ctx:        sigCtx,
					Topic:      br.name,
					Agent:      agentArg,
					Scope:      c.scope,
					CWD:        br.cwd,
					Wait:       true,
					Model:      c.model,
					Readonly:   c.readonly,
					Offline:    c.offline,
					Msg:        prompt,
					TimeoutSec: remaining,
					Out:        &askOb,
					Err:        &askEb,
				})
				iter++
				// Auto-record progress when the branch did not mark the task itself.
				if cur, _, _, err := board.TaskShow(c.pdir, task.ID); err == nil && cur.Status == "claimed" {
					outText := strings.TrimSpace(askOb.String())
					if outText == "" {
						outText = strings.TrimSpace(askEb.String())
					}
					if len([]rune(outText)) > 1000 {
						outText = string([]rune(outText)[:1000]) + "…"
					}
					if rc == 0 {
						if outText == "" {
							outText = "（本轮无输出）"
						}
						if _, uerr := board.TaskUpdate(c.pdir, task.ID, "proved", br.name, outText, c.from, c.cwd); uerr != nil {
							_, _ = board.TaskUpdate(c.pdir, task.ID, "open", "", "自动记录：本轮未能完成（"+uerr.Error()+"）", c.from, c.cwd)
						}
					} else {
						if outText == "" {
							outText = fmt.Sprintf("调用失败 rc=%d", rc)
						} else {
							outText = fmt.Sprintf("调用失败 rc=%d：%s", rc, outText)
						}
						_, _ = board.TaskUpdate(c.pdir, task.ID, "open", "", outText, c.from, c.cwd)
					}
				}
				elapsed := int(time.Since(tAsk).Seconds())
				mu.Lock()
				waveLines = append(waveLines, fmt.Sprintf("- Async %s 第 %d/%d 轮 T#%d: rc=%d, 耗时=%ds\n", br.name, iter, c.optRounds, task.ID, rc, elapsed))
				mu.Unlock()
				claimMu.Lock()
				activeWorkers--
				claimMu.Unlock()
				<-sem
			}
		}()
		if i < len(c.branches)-1 {
			mvSleepStagger(stagger)
		}
	}
	wg.Wait()

	run := mvDiscussRun{waveLog: strings.Join(waveLines, "")}
	converged := false
	if st, err := board.GetStats(c.pdir, 0); err == nil {
		converged = st.Converged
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

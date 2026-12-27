// [INPUT]: 依赖标准库 context/fmt/time、pkg/peercore/ratelimit 与同包 types.go/policy.go
// [OUTPUT]: 导出 Engine 与 NewEngine，实现事件驱动 DAG 任务自动解锁、信箱热唤醒、快照门控的证伪传播、AIMD 429 退避定时器收口与静默收敛调度内核
// [POS]: pkg/peercore/orchestrator 的核心调度状态机，单进程运行即退出，也可挂载到常驻宿主
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package orchestrator

import (
	"context"
	"fmt"
	"sort"
	"time"

	"github.com/exposir/agent-peer/pkg/peercore/ratelimit"
)

type workerRuntime struct {
	spec           WorkerSpec
	maxTurns       int
	turns          int
	running        bool
	mailCursor     int
	prevBoardSeq   int
	pendingRetry   *TurnRequest
	coolingUntil   time.Time
	synthesizedAt  int // board head seq at last Lead synthesis
	hasSynthesized bool
}

type doneSignal struct {
	workerIdx int
	req       TurnRequest
	outcome   TurnOutcome
}

// Engine executes an event-driven multi-agent orchestration session until natural quiescence or deadline.
type Engine struct {
	cfg       Config
	workers   []WorkerSpec
	backend   Backend
	limiter   *ratelimit.Limiter
	afterFunc func(time.Duration, func()) *time.Timer
}

// NewEngine constructs a configured Engine over workers and backend.
func NewEngine(cfg Config, workers []WorkerSpec, backend Backend) *Engine {
	if cfg.Mode == "" {
		cfg.Mode = ModeSwarm
	}
	if cfg.MaxTurnsPerWorker <= 0 {
		cfg.MaxTurnsPerWorker = 6
	}
	if cfg.PollInterval <= 0 {
		cfg.PollInterval = 80 * time.Millisecond
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	return &Engine{
		cfg:       cfg,
		workers:   append([]WorkerSpec(nil), workers...),
		backend:   backend,
		limiter:   ratelimit.New(cfg.RateLimit),
		afterFunc: time.AfterFunc,
	}
}

// Run executes the 3-pass event-driven loop until convergence, cancellation, or deadline.
func (e *Engine) Run(ctx context.Context) Result {
	if ctx == nil {
		ctx = context.Background()
	}
	if !e.cfg.Deadline.IsZero() {
		var cancel context.CancelFunc
		ctx, cancel = context.WithDeadline(ctx, e.cfg.Deadline)
		defer cancel()
	}
	res := Result{Mode: e.cfg.Mode}
	if len(e.workers) == 0 || e.backend == nil {
		return res
	}
	afterFunc := e.afterFunc
	if afterFunc == nil {
		afterFunc = time.AfterFunc
	}
	var timers []*time.Timer
	defer func() {
		for _, t := range timers {
			t.Stop()
		}
	}()

	initSnap, _ := e.backend.Snapshot(ctx)
	states := make([]*workerRuntime, len(e.workers))
	leadIdx := -1
	for i, w := range e.workers {
		mt := w.MaxTurns
		if mt <= 0 {
			mt = e.cfg.MaxTurnsPerWorker
		}
		states[i] = &workerRuntime{
			spec:         w,
			maxTurns:     mt,
			mailCursor:   initSnap.HeadSeq,
			prevBoardSeq: initSnap.HeadSeq,
		}
		if w.IsLead && leadIdx < 0 {
			leadIdx = i
		}
	}

	doneCh := make(chan doneSignal, max(8, len(states)*2))
	wakeCh := make(chan struct{}, 1)
	signalWake := func() {
		select {
		case wakeCh <- struct{}{}:
		default:
		}
	}

	emit := func(ev Event) {
		if ev.Time.IsZero() {
			ev.Time = e.cfg.Now()
		}
		res.Events = append(res.Events, ev)
		e.backend.OnEvent(ev)
	}

	activeCount := 0
	teammateActivitySeq := 0
	launchWorker := func(idx int, req TurnRequest) {
		st := states[idx]
		st.running = true
		prevActive := activeCount
		activeCount++
		now := e.cfg.Now()
		delay := e.limiter.ReserveLaunchDelay(now, prevActive)
		switch req.Trigger {
		case TriggerTask:
			res.TaskDispatches++
		case TriggerMail:
			res.MailWakeups++
		case TriggerLeadSynthesis:
			res.LeadSyntheses++
		}
		go func(wIdx int, r TurnRequest, wait time.Duration) {
			if wait > 0 {
				timer := time.NewTimer(wait)
				select {
				case <-ctx.Done():
					timer.Stop()
					doneCh <- doneSignal{workerIdx: wIdx, req: r, outcome: TurnOutcome{ExitCode: 143, Err: ctx.Err()}}
					return
				case <-timer.C:
				}
			}
			t0 := e.cfg.Now()
			out := e.backend.ExecuteTurn(ctx, r)
			if out.Duration <= 0 {
				out.Duration = e.cfg.Now().Sub(t0)
			}
			doneCh <- doneSignal{workerIdx: wIdx, req: r, outcome: out}
		}(idx, req, delay)
	}

	remainingBudget := func(now time.Time) time.Duration {
		if e.cfg.Deadline.IsZero() {
			return 0
		}
		return e.cfg.Deadline.Sub(now)
	}
	budgetExhausted := func(now time.Time) bool {
		if e.cfg.Deadline.IsZero() {
			return false
		}
		return e.cfg.Deadline.Sub(now) < e.cfg.MinRemaining
	}

	ticker := time.NewTicker(e.cfg.PollInterval)
	defer ticker.Stop()

	// Kick off immediately without waiting for first tick.
	signalWake()

	for {
		// Drain all completed worker signals first so state transitions are atomic.
		drained := true
		for drained {
			select {
			case sig := <-doneCh:
				activeCount--
				st := states[sig.workerIdx]
				st.running = false
				now := e.cfg.Now()

				willRetry := false
				if sig.outcome.RateLimited && ctx.Err() == nil && !budgetExhausted(now) {
					ok, attempt, delay, newLim := e.limiter.OnRateLimit(now, st.spec.ID, activeCount+1)
					if ok && (e.cfg.Deadline.IsZero() || now.Add(delay).Add(e.cfg.MinRemaining).Before(e.cfg.Deadline)) {
						willRetry = true
						res.RateLimitRetries++
						retryReq := sig.req
						st.pendingRetry = &retryReq
						st.coolingUntil = now.Add(delay)
						emit(Event{
							Kind:     "ratelimit.backoff",
							WorkerID: st.spec.ID,
							TaskID:   taskIDOf(sig.req.Task),
							Trigger:  sig.req.Trigger,
							Detail:   fmt.Sprintf("429 retry #%d in %s (limit=%d)", attempt, delay.Round(time.Millisecond), newLim),
							ExitCode: sig.outcome.ExitCode,
							Duration: sig.outcome.Duration,
						})
						timers = append(timers, afterFunc(delay, signalWake))
					}
				}
				if !willRetry {
					st.turns++
					res.TurnsExecuted++
					e.limiter.Clear(st.spec.ID)
					if sig.req.Trigger == TriggerLeadSynthesis {
						st.hasSynthesized = true
						if s, err := e.backend.Snapshot(ctx); err == nil {
							st.synthesizedAt = s.HeadSeq
						}
					} else if !st.spec.IsLead {
						teammateActivitySeq++
					}
					emit(Event{
						Kind:     "turn.done",
						WorkerID: st.spec.ID,
						TaskID:   taskIDOf(sig.req.Task),
						Trigger:  sig.req.Trigger,
						ExitCode: sig.outcome.ExitCode,
						Duration: sig.outcome.Duration,
					})
				}
				if sig.req.Task != nil {
					_ = e.backend.OnTaskTurnFinished(ctx, st.spec, sig.req.Task, sig.outcome, willRetry)
				}
				signalWake()
			default:
				drained = false
			}
		}

		now := e.cfg.Now()
		if ctx.Err() != nil || budgetExhausted(now) {
			for activeCount > 0 {
				<-doneCh
				activeCount--
			}
			if snap, err := e.backend.Snapshot(ctx); err == nil {
				res.Converged = snap.Converged
			}
			return res
		}

		snap, _ := e.backend.Snapshot(ctx)
		if snap.OpenTasks > 0 && snap.FailedTasks > 0 {
			if nFail, err := e.backend.FailUnsatisfiable(ctx); err == nil && nFail > 0 {
				res.UnsatisfiableFails += nFail
				if fresh, serr := e.backend.Snapshot(ctx); serr == nil {
					snap = fresh
				}
			}
		}
		if snap.Converged && activeCount == 0 {
			res.Converged = true
			return res
		}

		effLimit := e.limiter.EffectiveLimit(now)
		dispatched := 0

		// Pass 0: Re-dispatch any worker whose 429 cooldown just expired.
		for idx, st := range states {
			if activeCount >= effLimit {
				break
			}
			if st.running || st.pendingRetry == nil || now.Before(st.coolingUntil) {
				continue
			}
			req := *st.pendingRetry
			st.pendingRetry = nil
			st.coolingUntil = time.Time{}
			req.Snapshot = snap
			req.Remaining = remainingBudget(now)
			launchWorker(idx, req)
			dispatched++
		}

		// Pass 1: Unread peer mail / reply-to hot wakeup.
		if e.cfg.EnableMailWakeup {
			for idx, st := range states {
				if activeCount >= effLimit {
					break
				}
				if st.running || st.pendingRetry != nil || st.turns >= st.maxTurns {
					continue
				}
				if st.spec.IsLead && e.cfg.Mode == ModeSwarm {
					continue
				}
				mail, nextSeq, err := e.backend.PopUnreadMail(ctx, st.spec, st.mailCursor)
				if err != nil || len(mail) == 0 {
					continue
				}
				if st.spec.IsLead {
					hasActivePeers := activeCount > 0 || snap.OpenTasks > 0 || snap.ClaimedTasks > 0
					if !hasActivePeers {
						// Defer non-urgent mail into Pass 3 single-pass synthesis.
						continue
					}
					if !IsUrgentLeadMail(mail) {
						continue
					}
				} else if !HasWakeWorthyMail(mail) {
					st.mailCursor = max(st.mailCursor, nextSeq)
					continue
				}
				prevSeq := st.prevBoardSeq
				st.mailCursor = max(st.mailCursor, nextSeq)
				st.prevBoardSeq = max(st.prevBoardSeq, snap.HeadSeq)
				emit(Event{
					Kind:     "mail.wakeup",
					WorkerID: st.spec.ID,
					Trigger:  TriggerMail,
					Detail:   fmt.Sprintf("woke on %d unread post(s)", len(mail)),
				})
				launchWorker(idx, TurnRequest{
					Worker:    st.spec,
					Trigger:   TriggerMail,
					TurnIndex: st.turns + 1,
					MaxTurns:  st.maxTurns,
					Mail:      mail,
					Snapshot:  snap,
					PrevSeq:   prevSeq,
					Remaining: remainingBudget(now),
				})
				dispatched++
			}
		}

		// Pass 2: Unblocked DAG task auto-dispatch (least-turns-first fairness so idle peers are not starved).
		claimOrder := make([]int, len(states))
		for i := range states {
			claimOrder[i] = i
		}
		sort.SliceStable(claimOrder, func(a, b int) bool {
			return states[claimOrder[a]].turns < states[claimOrder[b]].turns
		})
		for _, idx := range claimOrder {
			st := states[idx]
			if activeCount >= effLimit {
				break
			}
			if st.running || st.pendingRetry != nil || st.turns >= st.maxTurns {
				continue
			}
			if st.spec.IsLead && e.cfg.Mode == ModeTeam && hasEligibleTeammate(states, idx) {
				continue
			}
			task, ok, err := e.backend.ClaimTask(ctx, st.spec)
			if err != nil || !ok || task == nil {
				continue
			}
			prevSeq := st.prevBoardSeq
			st.prevBoardSeq = max(st.prevBoardSeq, snap.HeadSeq)
			emit(Event{
				Kind:     "task.claimed",
				WorkerID: st.spec.ID,
				TaskID:   task.ID,
				Trigger:  TriggerTask,
				Detail:   task.Title,
			})
			launchWorker(idx, TurnRequest{
				Worker:    st.spec,
				Trigger:   TriggerTask,
				TurnIndex: st.turns + 1,
				MaxTurns:  st.maxTurns,
				Task:      task,
				Snapshot:  snap,
				PrevSeq:   prevSeq,
				Remaining: remainingBudget(now),
			})
			dispatched++
		}

		// Pass 3: Natural quiet convergence or single-pass Lead synthesis.
		if activeCount == 0 && dispatched == 0 && !anyCooling(states, now) {
			if e.cfg.Mode == ModeTeam && leadIdx >= 0 {
				lead := states[leadIdx]
				needSynth := lead.turns < lead.maxTurns &&
					(!lead.hasSynthesized || (teammateActivitySeq > 0 && snap.HeadSeq > lead.synthesizedAt))
				if needSynth {
					var bufferedMail []MailItem
					if e.cfg.EnableMailWakeup {
						if m, nextSeq, err := e.backend.PopUnreadMail(ctx, lead.spec, lead.mailCursor); err == nil {
							bufferedMail = m
							lead.mailCursor = max(lead.mailCursor, nextSeq)
						}
					}
					prevSeq := lead.prevBoardSeq
					lead.prevBoardSeq = max(lead.prevBoardSeq, snap.HeadSeq)
					emit(Event{
						Kind:     "lead.quiesced",
						WorkerID: lead.spec.ID,
						Trigger:  TriggerLeadSynthesis,
						Detail:   "all teammates quiescent; single-pass synthesis",
					})
					launchWorker(leadIdx, TurnRequest{
						Worker:    lead.spec,
						Trigger:   TriggerLeadSynthesis,
						TurnIndex: lead.turns + 1,
						MaxTurns:  lead.maxTurns,
						Mail:      bufferedMail,
						Snapshot:  snap,
						PrevSeq:   prevSeq,
						Remaining: remainingBudget(now),
					})
					continue
				}
			}
			res.Converged = snap.Converged || (snap.OpenTasks == 0 && snap.ClaimedTasks == 0)
			emit(Event{
				Kind:   "orchestration.converged",
				Detail: fmt.Sprintf("mode=%s converged=%v turns=%d", e.cfg.Mode, res.Converged, res.TurnsExecuted),
			})
			return res
		}

		// Wait reactively for a worker completion, wake signal, cooldown timer, or poll tick.
		select {
		case sig := <-doneCh:
			doneCh <- sig
		case <-wakeCh:
		case <-ticker.C:
		case <-ctx.Done():
		}
	}
}

func hasEligibleTeammate(states []*workerRuntime, leadIdx int) bool {
	for i, st := range states {
		if i == leadIdx {
			continue
		}
		if st.running || st.pendingRetry != nil || st.turns < st.maxTurns {
			return true
		}
	}
	return false
}

func anyCooling(states []*workerRuntime, now time.Time) bool {
	for _, st := range states {
		if st.pendingRetry != nil && st.coolingUntil.After(now) {
			return true
		}
	}
	return false
}

func taskIDOf(t *TaskItem) int {
	if t == nil {
		return 0
	}
	return t.ID
}

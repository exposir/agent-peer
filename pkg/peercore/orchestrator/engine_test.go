package orchestrator

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/exposir/agent-peer/pkg/peercore/ratelimit"
)

type fakeBackend struct {
	mu           sync.Mutex
	tasks        []*TaskItem
	mail         []MailItem
	headSeq      int
	failCalls    int
	rateLimitSet map[string]int // workerID -> remaining 429s
	onExec       func(b *fakeBackend, req TurnRequest) TurnOutcome
}

func (b *fakeBackend) Snapshot(_ context.Context) (BoardSnapshot, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	var s BoardSnapshot
	s.HeadSeq = b.headSeq
	for _, t := range b.tasks {
		switch t.Status {
		case "open":
			s.OpenTasks++
		case "claimed":
			s.ClaimedTasks++
		case "proved", "done":
			s.DoneTasks++
		case "refuted", "failed":
			s.FailedTasks++
		}
	}
	return s, nil
}

func (b *fakeBackend) FailUnsatisfiable(_ context.Context) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.failCalls++
	statusByID := make(map[int]string, len(b.tasks))
	for _, t := range b.tasks {
		statusByID[t.ID] = t.Status
	}
	failed := 0
	for _, t := range b.tasks {
		if t.Status != "open" {
			continue
		}
		for _, dep := range t.DependsOn {
			if st := statusByID[dep]; st == "refuted" || st == "failed" {
				t.Status = "failed"
				failed++
				break
			}
		}
	}
	return failed, nil
}

func (b *fakeBackend) ClaimTask(_ context.Context, w WorkerSpec) (*TaskItem, bool, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	statusByID := make(map[int]string, len(b.tasks))
	for _, t := range b.tasks {
		statusByID[t.ID] = t.Status
	}
	for _, t := range b.tasks {
		if t.Status != "open" {
			continue
		}
		if t.Assignee != "" && t.Assignee != w.ID && t.Assignee != w.Tag {
			continue
		}
		ready := true
		for _, dep := range t.DependsOn {
			if statusByID[dep] != "proved" && statusByID[dep] != "done" {
				ready = false
				break
			}
		}
		if !ready {
			continue
		}
		t.Status = "claimed"
		t.Owner = w.ID
		cp := *t
		return &cp, true, nil
	}
	return nil, false, nil
}

func (b *fakeBackend) PopUnreadMail(_ context.Context, w WorkerSpec, sinceSeq int) ([]MailItem, int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	var out []MailItem
	maxSeq := sinceSeq
	for _, m := range b.mail {
		if m.Seq <= sinceSeq || m.From == w.ID {
			continue
		}
		if m.To == w.ID || m.To == w.Tag || m.To == "*" {
			out = append(out, m)
			if m.Seq > maxSeq {
				maxSeq = m.Seq
			}
		}
	}
	return out, maxSeq, nil
}

func (b *fakeBackend) ExecuteTurn(_ context.Context, req TurnRequest) TurnOutcome {
	b.mu.Lock()
	if rem := b.rateLimitSet[req.Worker.ID]; rem > 0 {
		b.rateLimitSet[req.Worker.ID] = rem - 1
		b.mu.Unlock()
		return TurnOutcome{ExitCode: 4, RateLimited: true, Output: "429 rate limited"}
	}
	b.mu.Unlock()
	if b.onExec != nil {
		return b.onExec(b, req)
	}
	return TurnOutcome{ExitCode: 0, Output: "ok"}
}

func (b *fakeBackend) OnTaskTurnFinished(_ context.Context, _ WorkerSpec, task *TaskItem, out TurnOutcome, willRetry bool) error {
	if willRetry {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, t := range b.tasks {
		if t.ID == task.ID && t.Status == "claimed" {
			if out.ExitCode == 0 {
				t.Status = "proved"
			} else {
				t.Status = "open"
				t.Owner = ""
			}
			b.headSeq++
		}
	}
	return nil
}

func (b *fakeBackend) OnEvent(Event) {}

func TestEngineDAGUnlockMailWakeup429RetryAndLeadSynthesis(t *testing.T) {
	b := &fakeBackend{
		tasks: []*TaskItem{
			{ID: 1, Title: "Build API", Status: "open", Assignee: "w1"},
			{ID: 2, Title: "Build UI", Status: "open", Assignee: "w2"},
			{ID: 3, Title: "Integrate", Status: "open", DependsOn: []int{1, 2}},
		},
		rateLimitSet: map[string]int{"w1": 1},
	}
	var repliedByW1 bool
	var synthTriggered bool
	b.onExec = func(fb *fakeBackend, req TurnRequest) TurnOutcome {
		fb.mu.Lock()
		defer fb.mu.Unlock()
		if req.Trigger == TriggerTask && req.Task != nil && req.Task.ID == 2 {
			fb.headSeq++
			fb.mail = append(fb.mail, MailItem{
				Seq:  fb.headSeq,
				From: "w2",
				To:   "w1",
				Kind: "critique",
				Body: "please verify API error payload",
			})
		}
		if req.Trigger == TriggerMail && req.Worker.ID == "w1" {
			repliedByW1 = true
			fb.headSeq++
			fb.mail = append(fb.mail, MailItem{
				Seq:  fb.headSeq,
				From: "w1",
				To:   "lead",
				Kind: "finding",
				Body: "API payload verified",
			})
		}
		if req.Trigger == TriggerLeadSynthesis && req.Worker.ID == "lead" {
			synthTriggered = true
		}
		return TurnOutcome{ExitCode: 0, Output: "done"}
	}

	eng := NewEngine(Config{
		Mode:              ModeTeam,
		MaxTurnsPerWorker: 5,
		EnableMailWakeup:  true,
		PollInterval:      10 * time.Millisecond,
		RateLimit: ratelimit.Config{
			MaxGlobal:     4,
			BurstLimit:    4,
			LaunchSpacing: -1,
			BaseBackoff:   20 * time.Millisecond,
			MaxRetries:    2,
		},
	}, []WorkerSpec{
		{ID: "lead", Tag: "lead", IsLead: true},
		{ID: "w1", Tag: "w1"},
		{ID: "w2", Tag: "w2"},
	}, b)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	res := eng.Run(ctx)

	if !res.Converged {
		t.Fatalf("expected converged=true, got %+v", res)
	}
	if res.RateLimitRetries != 1 {
		t.Fatalf("RateLimitRetries = %d, want 1", res.RateLimitRetries)
	}
	if !repliedByW1 || res.MailWakeups < 1 {
		t.Fatalf("expected w1 mail hot-wakeup, replied=%v wakeups=%d", repliedByW1, res.MailWakeups)
	}
	if !synthTriggered || res.LeadSyntheses != 1 {
		t.Fatalf("expected single-pass lead synthesis, triggered=%v count=%d", synthTriggered, res.LeadSyntheses)
	}
	for _, task := range b.tasks {
		if task.Status != "proved" {
			t.Fatalf("task #%d status=%s, want proved", task.ID, task.Status)
		}
	}
	b.mu.Lock()
	failCalls := b.failCalls
	b.mu.Unlock()
	if failCalls != 0 {
		t.Fatalf("FailUnsatisfiable called %d times without refuted tasks, want 0", failCalls)
	}
}

func TestEngineSwarmFailsUnsatisfiableDownstream(t *testing.T) {
	b := &fakeBackend{
		tasks: []*TaskItem{
			{ID: 1, Title: "Broken Root", Status: "refuted"},
			{ID: 2, Title: "Downstream", Status: "open", DependsOn: []int{1}},
		},
	}
	eng := NewEngine(Config{
		Mode:              ModeSwarm,
		MaxTurnsPerWorker: 3,
		PollInterval:      10 * time.Millisecond,
		RateLimit:         ratelimit.Config{MaxGlobal: 2, LaunchSpacing: -1},
	}, []WorkerSpec{
		{ID: "w1", Tag: "w1"},
	}, b)
	res := eng.Run(context.Background())
	if !res.Converged || res.UnsatisfiableFails != 1 || res.LeadSyntheses != 0 {
		t.Fatalf("unexpected swarm unsatisfiable result: %+v", res)
	}
	if b.tasks[1].Status != "failed" {
		t.Fatalf("downstream task status=%s, want failed", b.tasks[1].Status)
	}
	b.mu.Lock()
	failCalls := b.failCalls
	b.mu.Unlock()
	if failCalls != 1 {
		t.Fatalf("FailUnsatisfiable called %d times with open+refuted tasks, want 1", failCalls)
	}
}

func TestEngineSkipsFailUnsatisfiableWhenNoOpenCandidate(t *testing.T) {
	b := &fakeBackend{
		tasks: []*TaskItem{{ID: 1, Title: "Broken Root", Status: "refuted"}},
	}
	eng := NewEngine(Config{
		Mode:              ModeSwarm,
		MaxTurnsPerWorker: 2,
		PollInterval:      10 * time.Millisecond,
		RateLimit:         ratelimit.Config{MaxGlobal: 2, LaunchSpacing: -1},
	}, []WorkerSpec{{ID: "w1", Tag: "w1"}}, b)
	res := eng.Run(context.Background())
	if !res.Converged || res.UnsatisfiableFails != 0 {
		t.Fatalf("unexpected refuted-only result: %+v", res)
	}
	b.mu.Lock()
	failCalls := b.failCalls
	b.mu.Unlock()
	if failCalls != 0 {
		t.Fatalf("FailUnsatisfiable called %d times with no open tasks, want 0", failCalls)
	}
}

func TestEngineStopsBackoffTimerOnContextCancel(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	b := &fakeBackend{
		tasks:        []*TaskItem{{ID: 1, Title: "Rate limited", Status: "open"}},
		rateLimitSet: map[string]int{"w1": 1},
	}
	eng := NewEngine(Config{
		Mode:              ModeSwarm,
		MaxTurnsPerWorker: 2,
		PollInterval:      10 * time.Millisecond,
		RateLimit: ratelimit.Config{
			MaxGlobal:     2,
			BurstLimit:    2,
			LaunchSpacing: -1,
			BaseBackoff:   50 * time.Millisecond,
			MaxRetries:    2,
		},
	}, []WorkerSpec{{ID: "w1", Tag: "w1"}}, b)
	var scheduled []*time.Timer
	eng.afterFunc = func(_ time.Duration, f func()) *time.Timer {
		timer := time.AfterFunc(time.Hour, f)
		scheduled = append(scheduled, timer)
		cancel()
		return timer
	}
	res := eng.Run(ctx)
	if res.Converged || res.RateLimitRetries != 1 {
		t.Fatalf("unexpected cancel result: %+v", res)
	}
	if len(scheduled) != 1 {
		t.Fatalf("scheduled timers = %d, want 1", len(scheduled))
	}
	if scheduled[0].Stop() {
		t.Fatalf("backoff timer still active after Run returned")
	}
}

func TestPolicyModeAndWakeFiltering(t *testing.T) {
	for _, tc := range []struct {
		in   string
		want Mode
		ok   bool
	}{
		{"", ModeSwarm, true},
		{"swarm", ModeSwarm, true},
		{"team", ModeTeam, true},
		{"LEAD", ModeTeam, true},
		{"invalid", ModeSwarm, false},
	} {
		got, ok := ParseMode(tc.in)
		if got != tc.want || ok != tc.ok {
			t.Fatalf("ParseMode(%q) = (%q,%v), want (%q,%v)", tc.in, got, ok, tc.want, tc.ok)
		}
	}

	if IsWakeWorthyKind("ack") || IsWakeWorthyKind("converge") || IsWakeWorthyKind("status") {
		t.Fatalf("courtesy/status kinds must not trigger wakeup")
	}
	if !IsWakeWorthyKind("critique") || !IsWakeWorthyKind("question") {
		t.Fatalf("substantive kinds must trigger wakeup")
	}
	if HasWakeWorthyMail([]MailItem{{Kind: "critique", NoWake: true}, {Kind: "ack"}}) {
		t.Fatalf("NoWake and ack mail must not wake peer")
	}
	if IsUrgentLeadMail([]MailItem{{From: "w1", Kind: "finding"}, {From: "w2", Kind: "question", NoWake: true}}) {
		t.Fatalf("non-urgent finding or NoWake question must not interrupt Lead")
	}
	for _, urgent := range []MailItem{
		{From: "human", Kind: "note"},
		{From: "schedule:daily", Kind: "note"},
		{From: "w1", Kind: "question"},
		{From: "w1", Kind: "blocker"},
		{From: "w1", Kind: "escalation"},
	} {
		if !IsUrgentLeadMail([]MailItem{urgent}) {
			t.Fatalf("expected urgent Lead wakeup for %+v", urgent)
		}
	}
}

func TestEngineUrgentLeadInterruptAntiStormAndFairness(t *testing.T) {
	// 1. Fairness + ack anti-storm + urgent Lead interruption while teammate is active.
	b := &fakeBackend{
		tasks: []*TaskItem{
			{ID: 1, Title: "First", Status: "open"},
			{ID: 2, Title: "Second", Status: "open", DependsOn: []int{1}},
		},
	}
	var mu sync.Mutex
	taskOwners := map[int]string{}
	leadEarlyWoke := false
	w1Blocked := make(chan struct{})
	b.onExec = func(fb *fakeBackend, req TurnRequest) TurnOutcome {
		if req.Trigger == TriggerTask && req.Task != nil {
			mu.Lock()
			taskOwners[req.Task.ID] = req.Worker.ID
			mu.Unlock()
			if req.Task.ID == 1 {
				// Send an ack (should NOT wake w2) and an urgent question to lead.
				fb.mu.Lock()
				fb.headSeq++
				fb.mail = append(fb.mail, MailItem{Seq: fb.headSeq, From: req.Worker.ID, To: "w2", Kind: "ack", Body: "thanks"})
				fb.headSeq++
				fb.mail = append(fb.mail, MailItem{Seq: fb.headSeq, From: req.Worker.ID, To: "lead", Kind: "question", Body: "need architectural decision"})
				fb.mu.Unlock()
				// Wait briefly so Lead's urgent early wake happens while T#1 is still in flight.
				select {
				case <-w1Blocked:
				case <-time.After(300 * time.Millisecond):
				}
			}
		}
		if req.Trigger == TriggerMail && req.Worker.IsLead {
			mu.Lock()
			leadEarlyWoke = true
			mu.Unlock()
			select {
			case <-w1Blocked:
			default:
				close(w1Blocked)
			}
		}
		return TurnOutcome{ExitCode: 0, Output: "ok"}
	}

	eng := NewEngine(Config{
		Mode:              ModeTeam,
		MaxTurnsPerWorker: 4,
		EnableMailWakeup:  true,
		PollInterval:      10 * time.Millisecond,
		RateLimit:         ratelimit.Config{MaxGlobal: 3, BurstLimit: 3, LaunchSpacing: -1},
	}, []WorkerSpec{
		{ID: "lead", Tag: "lead", IsLead: true},
		{ID: "w1", Tag: "w1"},
		{ID: "w2", Tag: "w2"},
	}, b)

	res := eng.Run(context.Background())
	if !res.Converged {
		t.Fatalf("expected convergence, got %+v", res)
	}
	mu.Lock()
	defer mu.Unlock()
	if !leadEarlyWoke {
		t.Fatalf("expected Lead urgent early wakeup on question while teammate active")
	}
	if taskOwners[1] == taskOwners[2] {
		t.Fatalf("fairness violated: same worker %s claimed both sequential tasks", taskOwners[1])
	}
	if res.MailWakeups != 1 {
		t.Fatalf("expected exactly 1 mail wakeup (urgent Lead only; ack suppressed), got %d", res.MailWakeups)
	}
}

func TestEngineContextCancelStopsPromptly(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	b := &fakeBackend{
		tasks: []*TaskItem{{ID: 1, Title: "Slow", Status: "open"}},
		onExec: func(_ *fakeBackend, _ TurnRequest) TurnOutcome {
			<-ctx.Done()
			return TurnOutcome{ExitCode: 143, Err: ctx.Err()}
		},
	}
	eng := NewEngine(Config{
		Mode:              ModeSwarm,
		MaxTurnsPerWorker: 2,
		PollInterval:      10 * time.Millisecond,
		RateLimit:         ratelimit.Config{MaxGlobal: 2, LaunchSpacing: -1},
	}, []WorkerSpec{{ID: "w1", Tag: "w1"}}, b)

	time.AfterFunc(80*time.Millisecond, cancel)
	t0 := time.Now()
	res := eng.Run(ctx)
	if res.Converged {
		t.Fatalf("cancelled run should not report Converged=true")
	}
	if time.Since(t0) > 2*time.Second {
		t.Fatalf("cancelled engine took too long: %v", time.Since(t0))
	}
}

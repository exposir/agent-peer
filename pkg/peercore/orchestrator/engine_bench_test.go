package orchestrator

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/exposir/agent-peer/pkg/peercore/ratelimit"
)

func BenchmarkPolicyUrgentAndWakeFiltering(b *testing.B) {
	mail := []MailItem{
		{Seq: 1, From: "w1", Kind: "finding", Body: "done"},
		{Seq: 2, From: "w2", Kind: "ack", Body: "ok"},
		{Seq: 3, From: "w3", Kind: "review", Body: "check edge case"},
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if !HasWakeWorthyMail(mail) {
			b.Fatal("expected wake-worthy mail")
		}
		if IsUrgentLeadMail(mail) {
			b.Fatal("expected non-urgent mail")
		}
	}
}

func BenchmarkEngineSwarmDAG100Tasks(b *testing.B) {
	workers := make([]WorkerSpec, 8)
	for i := range workers {
		workers[i] = WorkerSpec{
			ID:       fmt.Sprintf("w%d", i+1),
			Tag:      fmt.Sprintf("w%d", i+1),
			MaxTurns: 120,
		}
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		// 100-task 4-stage layered DAG (25 tasks per layer; layer k depends on layer k-1).
		tasks := make([]*TaskItem, 100)
		for tIdx := 0; tIdx < 100; tIdx++ {
			var deps []int
			if tIdx >= 25 {
				deps = []int{tIdx - 24} // depends on corresponding upstream task (1-indexed)
			}
			tasks[tIdx] = &TaskItem{
				ID:        tIdx + 1,
				Title:     fmt.Sprintf("T#%d", tIdx+1),
				Status:    "open",
				DependsOn: deps,
			}
		}
		backend := &fakeBackend{tasks: tasks}
		eng := NewEngine(Config{
			Mode:              ModeSwarm,
			MaxTurnsPerWorker: 120,
			EnableMailWakeup:  false,
			PollInterval:      50 * time.Millisecond,
			RateLimit:         ratelimit.Config{MaxGlobal: 8, BurstLimit: 8, LaunchSpacing: -1},
		}, workers, backend)
		res := eng.Run(context.Background())
		if !res.Converged || res.TaskDispatches != 100 {
			b.Fatalf("expected 100 converged dispatches, got %+v", res)
		}
	}
}

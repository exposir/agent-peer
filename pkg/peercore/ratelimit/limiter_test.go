package ratelimit

import (
	"sync"
	"testing"
	"time"
)

func TestBurstPacingAndAIMDRecovery(t *testing.T) {
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	l := New(Config{
		MaxGlobal:        6,
		BurstLimit:       2,
		LaunchSpacing:    500 * time.Millisecond,
		BaseBackoff:      2 * time.Second,
		RecoveryInterval: 10 * time.Second,
		MaxRetries:       2,
	})

	if d := l.ReserveLaunchDelay(now, 0); d != 0 {
		t.Fatalf("burst #1 delay = %v, want 0", d)
	}
	if d := l.ReserveLaunchDelay(now, 1); d != 0 {
		t.Fatalf("burst #2 delay = %v, want 0", d)
	}
	if d := l.ReserveLaunchDelay(now, 2); d != 500*time.Millisecond {
		t.Fatalf("post-burst #3 delay = %v, want 500ms", d)
	}
	if d := l.ReserveLaunchDelay(now, 3); d != time.Second {
		t.Fatalf("post-burst #4 delay = %v, want 1s", d)
	}

	ok, att, delay, lim := l.OnRateLimit(now, "w1", 4)
	if !ok || att != 1 || delay != 2*time.Second || lim != 3 {
		t.Fatalf("1st 429 = (%v,%d,%v,%d), want (true,1,2s,3)", ok, att, delay, lim)
	}
	if ids := l.CoolingIDs(now.Add(time.Second)); len(ids) != 1 || ids[0] != "w1" {
		t.Fatalf("CoolingIDs = %v, want [w1]", ids)
	}
	if _, cooling := l.CooldownUntil(now.Add(3*time.Second), "w1"); cooling {
		t.Fatalf("w1 should have exited cooldown after 3s")
	}

	ok, att, delay, lim = l.OnRateLimit(now.Add(3*time.Second), "w1", 3)
	if !ok || att != 2 || delay != 4*time.Second || lim != 2 {
		t.Fatalf("2nd 429 = (%v,%d,%v,%d), want (true,2,4s,2)", ok, att, delay, lim)
	}
	ok, att, _, _ = l.OnRateLimit(now.Add(8*time.Second), "w1", 2)
	if ok || att != 3 {
		t.Fatalf("3rd 429 should exceed maxRetries=2, got ok=%v att=%d", ok, att)
	}

	if got := l.EffectiveLimit(now.Add(15 * time.Second)); got != 3 {
		t.Fatalf("AIMD recovery limit = %d, want 3", got)
	}
	l.Clear("w1")
	if ok, att, _, _ := l.OnRateLimit(now.Add(20*time.Second), "w1", 3); !ok || att != 1 {
		t.Fatalf("Clear did not reset retry counter: ok=%v att=%d", ok, att)
	}
}

func TestShrinkDebounceMaxBackoffBurstResetAndRaceSafety(t *testing.T) {
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	l := New(Config{
		MaxGlobal:        8,
		BurstLimit:       2,
		LaunchSpacing:    500 * time.Millisecond,
		BaseBackoff:      2 * time.Second,
		MaxBackoff:       5 * time.Second,
		ShrinkDebounce:   1 * time.Second,
		RecoveryInterval: 10 * time.Second,
		MaxRetries:       4,
	})

	// Simultaneous 429s within shrinkDebounce only shrink concurrency once.
	_, _, d1, lim1 := l.OnRateLimit(now, "w1", 6)
	_, _, d2, lim2 := l.OnRateLimit(now.Add(200*time.Millisecond), "w2", 6)
	if lim1 != 5 || lim2 != 5 {
		t.Fatalf("shrink debounce violated: lim1=%d lim2=%d, want 5,5", lim1, lim2)
	}
	if d1 != 2*time.Second || d2 != 2*time.Second {
		t.Fatalf("initial delays = %v,%v, want 2s", d1, d2)
	}

	// Exponential backoff must cap at MaxBackoff (2s -> 4s -> 5s -> 5s).
	_, _, d3, _ := l.OnRateLimit(now.Add(3*time.Second), "w1", 5)
	_, _, d4, _ := l.OnRateLimit(now.Add(8*time.Second), "w1", 5)
	if d3 != 4*time.Second || d4 != 5*time.Second {
		t.Fatalf("backoff cap failed: d3=%v d4=%v, want 4s,5s", d3, d4)
	}

	// Recovery never exceeds MaxGlobal.
	tRec := now.Add(8 * time.Second)
	for i := 1; i <= 10; i++ {
		got := l.EffectiveLimit(tRec.Add(time.Duration(i*15) * time.Second))
		if got > 8 {
			t.Fatalf("EffectiveLimit exceeded MaxGlobal: %d", got)
		}
	}
	if got := l.EffectiveLimit(tRec.Add(200 * time.Second)); got != 8 {
		t.Fatalf("Expected full recovery to MaxGlobal=8, got %d", got)
	}

	// Burst window resets only when activeCount == 0 after quiet window.
	l2 := New(Config{MaxGlobal: 4, BurstLimit: 1, LaunchSpacing: 300 * time.Millisecond})
	_ = l2.ReserveLaunchDelay(now, 0)
	if d := l2.ReserveLaunchDelay(now.Add(5*time.Second), 1); d == 0 {
		t.Fatalf("burst must not reset while activeCount > 0")
	}
	if d := l2.ReserveLaunchDelay(now.Add(15*time.Second), 0); d != 0 {
		t.Fatalf("burst should reset after quiet window with activeCount == 0, got %v", d)
	}

	// Concurrent stress under -race.
	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			key := string(rune('a' + id))
			ts := now.Add(time.Duration(id) * 50 * time.Millisecond)
			_ = l.ReserveLaunchDelay(ts, id)
			_, _, _, _ = l.OnRateLimit(ts, key, 4)
			_ = l.CoolingIDs(ts.Add(time.Second))
			_, _ = l.CooldownUntil(ts, key)
			_ = l.EffectiveLimit(ts.Add(time.Minute))
			l.Clear(key)
		}(g)
	}
	wg.Wait()
}

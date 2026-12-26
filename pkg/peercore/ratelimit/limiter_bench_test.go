package ratelimit

import (
	"fmt"
	"testing"
	"time"
)

func BenchmarkReserveLaunchDelayAndEffectiveLimit(b *testing.B) {
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	l := New(Config{MaxGlobal: 24, BurstLimit: 4, LaunchSpacing: 600 * time.Millisecond})
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		ts := now.Add(time.Duration(i) * time.Millisecond)
		_ = l.EffectiveLimit(ts)
		_ = l.ReserveLaunchDelay(ts, i%4)
	}
}

func BenchmarkOnRateLimitAndClearParallel(b *testing.B) {
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	l := New(Config{MaxGlobal: 32, BurstLimit: 4, BaseBackoff: time.Second, MaxRetries: 5})
	ids := make([]string, 32)
	for i := range ids {
		ids[i] = fmt.Sprintf("worker-%02d", i)
	}
	b.ReportAllocs()
	b.ResetTimer()
	b.RunParallel(func(pb *testing.PB) {
		idx := 0
		for pb.Next() {
			id := ids[idx&31]
			idx++
			ts := now.Add(time.Duration(idx) * 10 * time.Millisecond)
			_, _, _, _ = l.OnRateLimit(ts, id, 8)
			l.Clear(id)
		}
	})
}

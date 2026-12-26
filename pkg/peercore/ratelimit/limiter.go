// [INPUT]: 依赖标准库 sync 与 time
// [OUTPUT]: 导出 Config 与 Limiter（错峰冷启动、AIMD 自适应并发与 429 指数退避冷却状态机）
// [POS]: pkg/peercore/ratelimit 的通用流控内核，供 agent-peer 与 agent-ensemble 共同复用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package ratelimit

import (
	"sync"
	"time"
)

const (
	DefaultMaxGlobal        = 24
	DefaultBurstLimit       = 4
	DefaultLaunchSpacing    = 600 * time.Millisecond
	DefaultBaseBackoff      = 2 * time.Second
	DefaultMaxBackoff       = 60 * time.Second
	DefaultShrinkDebounce   = 1 * time.Second
	DefaultRecoveryInterval = 90 * time.Second
	DefaultMaxRetries       = 5
)

// Config tunes burst pacing and AIMD 429 backoff behavior.
type Config struct {
	MaxGlobal        int
	BurstLimit       int
	LaunchSpacing    time.Duration // < 0 disables spacing; 0 uses DefaultLaunchSpacing
	BaseBackoff      time.Duration
	MaxBackoff       time.Duration
	ShrinkDebounce   time.Duration
	RecoveryInterval time.Duration
	MaxRetries       int
}

// Limiter coordinates staggered cold-start ignition and AIMD concurrency throttling on 429.
type Limiter struct {
	mu               sync.Mutex
	maxGlobal        int
	effectiveLimit   int
	burstLimit       int
	launchSpacing    time.Duration
	baseBackoff      time.Duration
	maxBackoff       time.Duration
	shrinkDebounce   time.Duration
	recoveryInterval time.Duration
	maxRetries       int

	burstTokensUsed  int
	lastLaunchAt     time.Time
	nextLaunchAt     time.Time
	lastRateLimitAt  time.Time
	lastShrinkAt     time.Time
	lastRecoveryAt   time.Time
	coolingUntilByID map[string]time.Time
	retriesByID      map[string]int
}

// New constructs a Limiter with sane defaults for any unset fields.
func New(cfg Config) *Limiter {
	maxG := cfg.MaxGlobal
	if maxG <= 0 {
		maxG = DefaultMaxGlobal
	}
	burst := cfg.BurstLimit
	if burst <= 0 {
		burst = DefaultBurstLimit
	}
	spacing := cfg.LaunchSpacing
	if spacing == 0 {
		spacing = DefaultLaunchSpacing
	} else if spacing < 0 {
		spacing = 0
	}
	base := cfg.BaseBackoff
	if base <= 0 {
		base = DefaultBaseBackoff
	}
	maxB := cfg.MaxBackoff
	if maxB <= 0 {
		maxB = max(base, DefaultMaxBackoff)
	} else if maxB < base {
		maxB = base
	}
	debounce := cfg.ShrinkDebounce
	if debounce <= 0 {
		debounce = DefaultShrinkDebounce
	}
	rec := cfg.RecoveryInterval
	if rec <= 0 {
		rec = DefaultRecoveryInterval
	}
	maxRet := cfg.MaxRetries
	if maxRet <= 0 {
		maxRet = DefaultMaxRetries
	}
	return &Limiter{
		maxGlobal:        maxG,
		effectiveLimit:   maxG,
		burstLimit:       burst,
		launchSpacing:    spacing,
		baseBackoff:      base,
		maxBackoff:       maxB,
		shrinkDebounce:   debounce,
		recoveryInterval: rec,
		maxRetries:       maxRet,
		coolingUntilByID: make(map[string]time.Time),
		retriesByID:      make(map[string]int),
	}
}

// EffectiveLimit returns the AIMD-adjusted concurrency ceiling (recovering +1 per quiet interval).
func (l *Limiter) EffectiveLimit(now time.Time) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.maybeRecoverLocked(now)
	return l.effectiveLimit
}

func (l *Limiter) maybeRecoverLocked(now time.Time) {
	if l.effectiveLimit >= l.maxGlobal || l.lastRateLimitAt.IsZero() {
		return
	}
	anchor := l.lastRateLimitAt
	if l.lastRecoveryAt.After(anchor) {
		anchor = l.lastRecoveryAt
	}
	if now.Sub(anchor) >= l.recoveryInterval {
		l.effectiveLimit = min(l.maxGlobal, l.effectiveLimit+1)
		l.lastRecoveryAt = now
	}
}

// ReserveLaunchDelay paces launches beyond the initial burst window.
func (l *Limiter) ReserveLaunchDelay(now time.Time, activeCount int) time.Duration {
	l.mu.Lock()
	defer l.mu.Unlock()

	if !l.lastLaunchAt.IsZero() && now.Sub(l.lastLaunchAt) > max(2*time.Second, l.launchSpacing*4) && activeCount == 0 {
		l.burstTokensUsed = 0
	}
	l.burstTokensUsed++
	l.lastLaunchAt = now

	var target time.Time
	if !l.nextLaunchAt.IsZero() && l.nextLaunchAt.After(now) {
		target = l.nextLaunchAt
	}
	if l.launchSpacing > 0 && l.burstTokensUsed > l.burstLimit {
		base := now
		if !target.IsZero() && target.After(base) {
			base = target
		}
		target = base.Add(l.launchSpacing)
	}
	if target.After(now) {
		l.nextLaunchAt = target
		l.lastLaunchAt = target
		return target.Sub(now)
	}
	return 0
}

// CoolingIDs returns IDs currently waiting out a 429 exponential backoff window.
func (l *Limiter) CoolingIDs(now time.Time) []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.coolingUntilByID) == 0 {
		return nil
	}
	var out []string
	for id, until := range l.coolingUntilByID {
		if until.After(now) {
			out = append(out, id)
		} else {
			delete(l.coolingUntilByID, id)
		}
	}
	return out
}

// CooldownUntil reports whether id is currently cooling down and when it expires.
func (l *Limiter) CooldownUntil(now time.Time, id string) (time.Time, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	until, ok := l.coolingUntilByID[id]
	if !ok {
		return time.Time{}, false
	}
	if !until.After(now) {
		delete(l.coolingUntilByID, id)
		return time.Time{}, false
	}
	return until, true
}

// OnRateLimit records a 429 event for id, shrinks concurrency, and computes backoff.
func (l *Limiter) OnRateLimit(now time.Time, id string, currentActive int) (shouldRetry bool, attempt int, delay time.Duration, newLimit int) {
	l.mu.Lock()
	defer l.mu.Unlock()

	attempt = l.retriesByID[id] + 1
	if attempt > l.maxRetries {
		delete(l.coolingUntilByID, id)
		return false, attempt, 0, l.effectiveLimit
	}
	l.retriesByID[id] = attempt
	l.lastRateLimitAt = now

	if l.lastShrinkAt.IsZero() || now.Sub(l.lastShrinkAt) >= min(l.shrinkDebounce, l.baseBackoff) {
		observed := l.effectiveLimit
		if currentActive > 0 && currentActive < observed {
			observed = currentActive
		}
		l.effectiveLimit = max(1, observed-1)
		l.lastShrinkAt = now
	}

	delay = l.baseBackoff
	for i := 1; i < attempt; i++ {
		delay *= 2
		if delay >= l.maxBackoff {
			delay = l.maxBackoff
			break
		}
	}
	until := now.Add(delay)
	l.coolingUntilByID[id] = until
	if until.After(l.nextLaunchAt) {
		l.nextLaunchAt = until
	}
	return true, attempt, delay, l.effectiveLimit
}

// Clear resets retry and cooldown bookkeeping once a worker turn succeeds or terminates.
func (l *Limiter) Clear(id string) {
	l.mu.Lock()
	delete(l.coolingUntilByID, id)
	delete(l.retriesByID, id)
	l.mu.Unlock()
}

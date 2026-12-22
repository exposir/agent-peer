package store

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
	"time"
)

// StaleReaper is an optional hook (wired by internal/proc) to reap orphan processes when taking over a dead lock.
var StaleReaper func(lockDir string, stderr io.Writer)

// LockManager tracks locks held by this process for clean LIFO release on exit.
type LockManager struct {
	mu      sync.Mutex
	held    []string
	mainDir string
}

func NewLockManager() *LockManager {
	return &LockManager{}
}

func (lm *LockManager) Hold(lockDir string) {
	lm.mu.Lock()
	defer lm.mu.Unlock()
	lm.held = append(lm.held, lockDir)
}

func (lm *LockManager) SetTopicLock(lockDir string) {
	lm.mu.Lock()
	defer lm.mu.Unlock()
	lm.mainDir = lockDir
}

func (lm *LockManager) ReleaseAll() {
	lm.mu.Lock()
	held := append([]string(nil), lm.held...)
	mainDir := lm.mainDir
	lm.held = nil
	lm.mainDir = ""
	lm.mu.Unlock()

	myPID := strconv.Itoa(os.Getpid())
	for _, l := range held {
		if ReadTrim(filepath.Join(l, "pid")) == myPID {
			_ = os.RemoveAll(l)
		}
	}
	if mainDir != "" {
		_ = os.Remove(filepath.Dir(mainDir)) // rmdir empty topic shell only
	}
}

// LockAlive returns (pid, true) if $topicDir/lock is held by a live process or freshly created (<60s without pid).
func LockAlive(topicDir string) (int, bool) {
	ldir := filepath.Join(topicDir, "lock")
	st, err := os.Stat(ldir)
	if err != nil || !st.IsDir() {
		return 0, false
	}
	pidStr := ReadTrim(filepath.Join(ldir, "pid"))
	if pidStr != "" {
		pid, err := strconv.Atoi(pidStr)
		if err == nil && PIDAlive(pid) {
			return pid, true
		}
		return 0, false
	}
	if time.Since(st.ModTime()) < 60*time.Second {
		return 0, true
	}
	return 0, false
}

// TryMutex atomically acquires a directory mutex compatible with peer-dashboard (lock/{pid,info,round}),
// using a sibling flock guard during stale-lock takeover to eliminate the rm -rf + mkdir race!
func TryMutex(lockDir string, stderr io.Writer) bool {
	parent := filepath.Dir(lockDir)
	_ = os.MkdirAll(parent, 0o755)
	myPID := strconv.Itoa(os.Getpid())

	if os.Mkdir(lockDir, 0o755) == nil {
		_ = os.WriteFile(filepath.Join(lockDir, "pid"), []byte(myPID+"\n"), 0o644)
		return true
	}

	// Sibling flock serializes stale lock inspection & takeover across processes.
	guardPath := lockDir + ".guard"
	gf, err := os.OpenFile(guardPath, os.O_CREATE|os.O_RDWR, 0o644)
	if err == nil {
		_ = syscall.Flock(int(gf.Fd()), syscall.LOCK_EX)
		defer func() {
			_ = syscall.Flock(int(gf.Fd()), syscall.LOCK_UN)
			_ = gf.Close()
		}()
	}

	// Retry mkdir once inside guard in case lock was just released.
	if os.Mkdir(lockDir, 0o755) == nil {
		_ = os.WriteFile(filepath.Join(lockDir, "pid"), []byte(myPID+"\n"), 0o644)
		return true
	}

	pidStr := ReadTrim(filepath.Join(lockDir, "pid"))
	if pidStr != "" {
		if pidStr == myPID {
			return true
		}
		if pid, err := strconv.Atoi(pidStr); err == nil && PIDAlive(pid) {
			return false
		}
		if StaleReaper != nil {
			StaleReaper(lockDir, stderr)
		}
		_ = os.RemoveAll(lockDir)
		if os.Mkdir(lockDir, 0o755) == nil {
			_ = os.WriteFile(filepath.Join(lockDir, "pid"), []byte(myPID+"\n"), 0o644)
			return true
		}
		return false
	}

	// No pid file yet: give creator 60s grace window (matches peer-dashboard DEADLOCK_GRACE_SEC).
	if st, err := os.Stat(lockDir); err == nil && time.Since(st.ModTime()) >= 60*time.Second {
		if StaleReaper != nil {
			StaleReaper(lockDir, stderr)
		}
		_ = os.RemoveAll(lockDir)
		if os.Mkdir(lockDir, 0o755) == nil {
			_ = os.WriteFile(filepath.Join(lockDir, "pid"), []byte(myPID+"\n"), 0o644)
			return true
		}
	}
	return false
}

// WaitFastMutex waits for short critical-section mutexes (50ms poll).
func WaitFastMutex(lockDir, desc string, waitSec int, stderr io.Writer) error {
	if TryMutex(lockDir, stderr) {
		return nil
	}
	deadline := time.Now().Add(time.Duration(waitSec) * time.Second)
	for time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
		if TryMutex(lockDir, stderr) {
			return nil
		}
	}
	return fmt.Errorf("peer: 等待 %s 超时", desc)
}

// WaitMutex waits for a resource mutex with step interval and progress notice.
func WaitMutex(lockDir, desc string, waitSec, stepSec int, stderr io.Writer) error {
	if TryMutex(lockDir, stderr) {
		return nil
	}
	if stepSec <= 0 {
		stepSec = 2
	}
	start := time.Now()
	fmt.Fprintf(stderr, "[peer] %s 被占用，排队等待，最多 %d 秒\n", desc, waitSec)
	waited := 0
	for waited < waitSec {
		time.Sleep(time.Duration(stepSec) * time.Second)
		waited += stepSec
		if TryMutex(lockDir, stderr) {
			fmt.Fprintf(stderr, "[peer] %s 排队结束（约 %d 秒）\n", desc, int(time.Since(start).Seconds()))
			return nil
		}
	}
	return fmt.Errorf("peer: 等待 %s 超过 %d 秒仍被占用，没有发出", desc, waitSec)
}

// CountRunning counts active running rounds in scope.
func (c *Config) CountRunning(scope string) int {
	tf := c.CurrentFile(scope, ".topics")
	topics := ReadLines(tf)
	n := 0
	for _, t := range topics {
		if _, alive := LockAlive(c.TopicDir(t)); alive {
			n++
		}
	}
	return n
}

// Admit acquires both the topic lock and scope concurrency slot atomically.
// Returns: 0=acquired, 1=busy without --wait, 2=timeout.
func (c *Config) Admit(lm *LockManager, topic, scope string, waitFlag bool, stderr io.Writer) int {
	dir := c.TopicDir(topic)
	lockDir := filepath.Join(dir, "lock")
	myPID := strconv.Itoa(os.Getpid())
	if ReadTrim(filepath.Join(lockDir, "pid")) == myPID {
		return 0
	}

	var adm, tf string
	if scope != "" {
		adm = c.CurrentFile(scope, ".admit")
		tf = c.CurrentFile(scope, ".topics")
	}
	lim := c.WaitSec
	step := c.WaitStepSec
	if step <= 0 {
		step = 2
	}
	said := false
	waited := 0

	for {
		if adm != "" {
			if err := WaitFastMutex(adm, fmt.Sprintf("作用域 %s 的并发名额登记", scope), lim, stderr); err != nil {
				fmt.Fprintln(stderr, err.Error())
				return 2
			}
		}
		busy := false
		cnt := 0
		if _, alive := LockAlive(dir); alive {
			busy = true
		} else if scope != "" && func() bool { cnt = c.CountRunning(scope); return cnt >= c.MaxParallel }() {
			// full
		} else if TryMutex(lockDir, stderr) {
			lm.Hold(lockDir)
			lm.SetTopicLock(lockDir)
			if scope != "" {
				_ = AppendUniqueLine(tf, topic)
			}
			if adm != "" {
				_ = os.RemoveAll(adm)
			}
			if said {
				fmt.Fprintf(stderr, "[peer] 话题 %s 排队结束（约 %d 秒），开始发送\n", topic, waited)
			}
			return 0
		} else {
			busy = true
		}
		if adm != "" {
			_ = os.RemoveAll(adm)
		}

		if busy {
			lpid := ReadTrim(filepath.Join(lockDir, "pid"))
			if !waitFlag {
				fmt.Fprintf(stderr, "peer: 话题 %s 上一轮还没结束（进程 %s），等它返回再发，或加 --wait 排队\n", topic, lpid)
				return 1
			}
			if !said {
				fmt.Fprintf(stderr, "[peer] 话题 %s 上一轮还没结束（进程 %s），排队等待，最多 %d 秒\n", topic, lpid, lim)
				said = true
			}
			if waited >= lim {
				fmt.Fprintf(stderr, "peer: 排队超过 %d 秒，话题 %s 仍被占用，没有发出\n", lim, topic)
				return 2
			}
		} else {
			if !said {
				fmt.Fprintf(stderr, "[peer] 作用域 %s 已有 %d 轮在跑（上限 %d），话题 %s 排队等空位，最多 %d 秒\n", scope, cnt, c.MaxParallel, topic, lim)
				said = true
			}
			if waited >= lim {
				fmt.Fprintf(stderr, "peer: 排队超过 %d 秒仍没有空位，话题 %s 没有发出\n", lim, topic)
				return 2
			}
		}
		time.Sleep(time.Duration(step) * time.Second)
		waited += step
	}
}

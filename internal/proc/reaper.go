// [INPUT]: 依赖系统调用 syscall（进程组 PGID/信号）、lsof 标记句柄探测与同包 ExecOpts/TokenEnv
// [OUTPUT]: 提供 RunWithTimeout 子进程组生命周期执行器、软超时续期重检定时器与 ReapStaleRound 孤儿进程树清道夫
// [POS]: internal/proc 的防孤儿进程与超时控制核心，通过 PEER_ROUND 令牌防止 PID 复用误杀
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package proc

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// TokenEnv is the per-round secret injected into every child process so stale
// process groups can be verified before they are killed (PID/PGID reuse guard).
const TokenEnv = "PEER_ROUND"

var lsofPath = func() string {
	if p, err := exec.LookPath("lsof"); err == nil {
		return p
	}
	if st, err := os.Stat("/usr/sbin/lsof"); err == nil && !st.IsDir() {
		return "/usr/sbin/lsof"
	}
	return ""
}()

func genToken() string {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("%d-%d-%d", os.Getpid(), time.Now().Unix(), time.Now().UnixNano()%100000)
	}
	return fmt.Sprintf("%d-%d-%s", os.Getpid(), time.Now().Unix(), hex.EncodeToString(b[:]))
}

func setEnv(env []string, key, val string) []string {
	prefix := key + "="
	out := make([]string, 0, len(env)+1)
	for _, kv := range env {
		if strings.HasPrefix(kv, prefix) {
			continue
		}
		out = append(out, kv)
	}
	return append(out, prefix+val)
}

// pidAlive matches peer.sh: a zombie (ps stat starts with Z) counts as dead.
func pidAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	out, err := exec.Command("ps", "-o", "stat=", "-p", strconv.Itoa(pid)).Output()
	if err != nil {
		return false
	}
	st := strings.TrimSpace(string(out))
	return st != "" && !strings.HasPrefix(st, "Z")
}

type psRow struct {
	pid, sid, pgid int
	stat           string
	rest           string
}

// psTable returns process rows for the active platform. Linux exposes SID via
// `ps -eo ...sid=...`; macOS ps has no sid keyword so only PGID is collected
// (macOS sessions are matched through marker FD + PGID instead).
func psTable() []psRow {
	var out []byte
	var err error
	if runtime.GOOS == "linux" {
		out, err = exec.Command("ps", "-eo", "pid=,sid=,pgid=,stat=,args=").Output()
	} else {
		out, err = exec.Command("ps", "-eo", "pid=,pgid=,stat=,args=").Output()
	}
	if err != nil {
		return nil
	}
	withSID := runtime.GOOS == "linux"
	var rows []psRow
	for _, ln := range strings.Split(string(out), "\n") {
		f := strings.Fields(ln)
		if len(f) < 4 {
			continue
		}
		pid, e1 := strconv.Atoi(f[0])
		if e1 != nil {
			continue
		}
		var sid, pgid int
		var stat string
		var rest string
		if withSID {
			var e2, e3 error
			sid, e2 = strconv.Atoi(f[1])
			pgid, e3 = strconv.Atoi(f[2])
			if e2 != nil || e3 != nil {
				continue
			}
			stat = f[3]
			if len(f) > 4 {
				if idx := strings.Index(ln, f[3]); idx >= 0 {
					rest = strings.TrimSpace(ln[idx+len(f[3]):])
				}
			}
		} else {
			var e2 error
			pgid, e2 = strconv.Atoi(f[1])
			if e2 != nil {
				continue
			}
			stat = f[2]
			if len(f) > 3 {
				if idx := strings.Index(ln, f[2]); idx >= 0 {
					rest = strings.TrimSpace(ln[idx+len(f[2]):])
				}
			}
		}
		rows = append(rows, psRow{pid: pid, sid: sid, pgid: pgid, stat: stat, rest: rest})
	}
	return rows
}

// procHasToken checks Linux /proc/<pid>/environ for the exact NUL-separated entry PEER_TOKEN=<tok>.
func procHasToken(pid int, tok string) bool {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/environ", pid))
	if err != nil {
		return false
	}
	want := TokenEnv + "=" + tok
	for _, entry := range strings.Split(string(b), "\x00") {
		if entry == want {
			return true
		}
	}
	return false
}

func markerFDHolders(marker string) []int {
	if lsofPath == "" {
		return nil
	}
	out, err := exec.Command(lsofPath, "-t", "--", marker).Output()
	if err != nil {
		return nil
	}
	var pids []int
	for _, ln := range strings.Split(string(out), "\n") {
		ln = strings.TrimSpace(ln)
		if ln == "" {
			continue
		}
		if p, err := strconv.Atoi(ln); err == nil {
			pids = append(pids, p)
		}
	}
	return pids
}

// roundPIDs returns the live processes belonging to this round.
//
// Linux: session id matches sid AND /proc/<pid>/environ carries PEER_TOKEN=<tok>.
// macOS: marker FD holders via lsof; only when the marker is still held (or this
// is the owning round) also fall back to PGID matching to catch close_fds=True
// children. Never kills an unrelated process that reused the PGID.
func roundPIDs(sid int, tok string, roundsDir string, own bool) []int {
	if sid <= 0 || tok == "" {
		return nil
	}
	self := os.Getpid()
	seen := map[int]bool{}
	var out []int
	add := func(p int) {
		if p <= 0 || p == self || seen[p] {
			return
		}
		seen[p] = true
		out = append(out, p)
	}

	if runtime.GOOS == "linux" {
		if _, err := os.Stat("/proc/self"); err == nil {
			for _, r := range psTable() {
				if r.sid != sid || strings.HasPrefix(r.stat, "Z") {
					continue
				}
				if procHasToken(r.pid, tok) {
					add(r.pid)
				}
			}
			return out
		}
	}

	if lsofPath == "" || roundsDir == "" {
		return nil
	}
	marker := filepath.Join(roundsDir, tok)
	if st, err := os.Stat(marker); err != nil || st.IsDir() {
		return nil
	}
	fdPIDs := markerFDHolders(marker)
	for _, p := range fdPIDs {
		add(p)
	}
	if len(fdPIDs) > 0 || own {
		for _, r := range psTable() {
			if r.pgid != sid || strings.HasPrefix(r.stat, "Z") {
				continue
			}
			add(r.pid)
		}
	}
	if own && pidAlive(sid) {
		add(sid)
	}
	return out
}

// KillRound terminates every live process in the round's session: SIGTERM,
// then poll 10x200ms, then SIGKILL. Returns the number of processes found.
func KillRound(sid int, tok string, roundsDir string) int {
	return killRound(sid, tok, roundsDir, false)
}

func killRound(sid int, tok string, roundsDir string, own bool) int {
	pids := roundPIDs(sid, tok, roundsDir, own)
	n := len(pids)
	if n == 0 {
		return 0
	}
	for _, p := range pids {
		_ = syscall.Kill(p, syscall.SIGTERM)
	}
	for i := 0; i < 10; i++ {
		pids = roundPIDs(sid, tok, roundsDir, own)
		if len(pids) == 0 {
			break
		}
		time.Sleep(200 * time.Millisecond)
	}
	if len(pids) > 0 {
		for _, p := range pids {
			_ = syscall.Kill(p, syscall.SIGKILL)
		}
	}
	return n
}

func parseRoundFile(lockDir string) (int, string) {
	b, err := os.ReadFile(filepath.Join(lockDir, "round"))
	if err != nil {
		return 0, ""
	}
	var sid int
	tok := ""
	for _, ln := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(ln, "sid=") {
			v := strings.TrimSpace(strings.TrimPrefix(ln, "sid="))
			if n, err := strconv.Atoi(v); err == nil {
				sid = n
			}
		} else if strings.HasPrefix(ln, "token=") {
			tok = strings.TrimSpace(strings.TrimPrefix(ln, "token="))
		}
	}
	if tok != "" && (strings.ContainsAny(tok, "/\\") || tok == "." || tok == "..") {
		tok = ""
	}
	return sid, tok
}

// ReapStale reaps orphan processes left behind by a killed previous peer round
// that was recorded in $lockDir/round. It always removes the macOS round marker.
func ReapStale(lockDir, roundsDir string, stderr io.Writer) {
	sid, tok := parseRoundFile(lockDir)
	if sid <= 0 || tok == "" {
		return
	}
	n := KillRound(sid, tok, roundsDir)
	if roundsDir != "" {
		_ = os.Remove(filepath.Join(roundsDir, tok))
	}
	if n > 0 && stderr != nil {
		fmt.Fprintf(stderr, "[peer] 上一轮的 peer 已退出，收掉它留下的残留进程 %d 个（会话 %d）\n", n, sid)
	}
}

// ProcInfo describes one process belonging to a running round.
type ProcInfo struct {
	PID     int
	PPID    int
	Elapsed string
	Stat    string
	Args    string
}

// RoundChildProcs returns live processes of the round recorded in $lockDir/round,
// for `peer running` to display.
func RoundChildProcs(lockDir, roundsDir string) []ProcInfo {
	sid, tok := parseRoundFile(lockDir)
	if sid <= 0 || tok == "" {
		return nil
	}
	return processInfo(roundPIDs(sid, tok, roundsDir, false))
}

// RoundPIDs returns only the live PIDs of the round recorded in $lockDir/round.
func RoundPIDs(lockDir, roundsDir string) []int {
	sid, tok := parseRoundFile(lockDir)
	if sid <= 0 || tok == "" {
		return nil
	}
	return roundPIDs(sid, tok, roundsDir, false)
}

func ppidOf(pid int) int {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err == nil {
		s := string(b)
		if i := strings.LastIndex(s, ")"); i >= 0 && i+2 < len(s) {
			f := strings.Fields(s[i+2:])
			if len(f) >= 2 {
				if p, err := strconv.Atoi(f[1]); err == nil {
					return p
				}
			}
		}
	}
	out, err := exec.Command("ps", "-o", "ppid=", "-p", strconv.Itoa(pid)).Output()
	if err != nil {
		return 0
	}
	p, _ := strconv.Atoi(strings.TrimSpace(string(out)))
	return p
}

func processInfo(pids []int) []ProcInfo {
	if len(pids) == 0 {
		return nil
	}
	args := make([]string, 0, len(pids))
	for _, p := range pids {
		args = append(args, strconv.Itoa(p))
	}
	out, err := exec.Command("ps", "-o", "pid=,ppid=,etime=,stat=,args=", "-p", strings.Join(args, ",")).Output()
	if err != nil {
		return nil
	}
	var res []ProcInfo
	for _, ln := range strings.Split(string(out), "\n") {
		f := strings.Fields(ln)
		if len(f) < 4 {
			continue
		}
		pid, e1 := strconv.Atoi(f[0])
		ppid, e2 := strconv.Atoi(f[1])
		if e1 != nil || e2 != nil {
			continue
		}
		idx := strings.Index(ln, f[3])
		rest := ""
		if idx >= 0 {
			rest = strings.TrimSpace(ln[idx+len(f[3]):])
		}
		res = append(res, ProcInfo{PID: pid, PPID: ppid, Elapsed: f[2], Stat: f[3], Args: rest})
	}
	return res
}

// ExecWithTimeout runs name/args in a new session (setsid) and ensures every
// process in that session is reaped on normal exit, timeout, or peer signal.
func ExecWithTimeout(ctx context.Context, name string, args []string, opts ExecOpts) (ExecResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	sigCh := make(chan os.Signal, 4)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP)
	defer signal.Stop(sigCh)

	tok := genToken()
	var markerPath string
	var markerFile *os.File
	if runtime.GOOS != "linux" && opts.RoundsDir != "" {
		if err := os.MkdirAll(opts.RoundsDir, 0o755); err == nil {
			markerPath = filepath.Join(opts.RoundsDir, tok)
			if f, err := os.OpenFile(markerPath, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o644); err == nil {
				_ = f.Close()
				if rf, err := os.Open(markerPath); err == nil {
					markerFile = rf
				}
			}
		}
	}

	env := opts.Env
	if env == nil {
		env = os.Environ()
	}
	env = setEnv(env, TokenEnv, tok)
	if opts.Dir != "" {
		env = setEnv(env, "PWD", opts.Dir)
	}

	cmd := exec.Command(name, args...)
	if opts.Dir != "" {
		cmd.Dir = opts.Dir
	}
	cmd.Env = env
	cmd.Stdin = opts.Stdin
	cmd.Stdout = opts.Stdout
	cmd.Stderr = opts.Stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if markerFile != nil {
		cmd.ExtraFiles = []*os.File{markerFile}
	}

	if err := cmd.Start(); err != nil {
		if markerFile != nil {
			_ = markerFile.Close()
		}
		if markerPath != "" {
			_ = os.Remove(markerPath)
		}
		return ExecResult{ExitCode: 127}, err
	}
	sid := cmd.Process.Pid
	if markerFile != nil {
		_ = markerFile.Close()
	}
	if opts.LockDir != "" {
		_ = os.WriteFile(filepath.Join(opts.LockDir, "round"),
			[]byte(fmt.Sprintf("sid=%d\ntoken=%s\n", sid, tok)), 0o644)
	}

	waitCh := make(chan error, 1)
	go func() { waitCh <- cmd.Wait() }()

	var timer *time.Timer
	var timerC <-chan time.Time
	startTime := time.Now()
	extensions := 0
	if opts.Timeout > 0 {
		timer = time.NewTimer(opts.Timeout)
		timerC = timer.C
	}
	stopEscalation := make(chan struct{})
	var escOnce sync.Once
	closeEscalation := func() { escOnce.Do(func() { close(stopEscalation) }) }

	wctx, cancelWatcher := context.WithCancel(ctx)
	defer cancelWatcher()
	if opts.Watcher != nil {
		go opts.Watcher(wctx, func() {
			_ = killRound(sid, tok, opts.RoundsDir, true)
		})
	}

	var res ExecResult
	var waitErr error
	signaledOnce := false
	canceled := false
	sigC := (<-chan os.Signal)(sigCh)
	ctxDone := ctx.Done()

loop:
	for {
		select {
		case waitErr = <-waitCh:
			break loop
		case <-timerC:
			if opts.OnTimeoutCheck != nil {
				if next := opts.OnTimeoutCheck(time.Since(startTime), extensions); next > 0 {
					extensions++
					timer.Reset(next)
					continue
				}
			}
			res.TimedOut = true
			timerC = nil
			_ = syscall.Kill(-sid, syscall.SIGTERM)
			_ = syscall.Kill(sid, syscall.SIGTERM)
			go func() {
				select {
				case <-time.After(1 * time.Second):
					_ = syscall.Kill(-sid, syscall.SIGKILL)
					_ = syscall.Kill(sid, syscall.SIGKILL)
				case <-stopEscalation:
				}
			}()
		case <-sigC:
			sigC = nil
			if !signaledOnce {
				signaledOnce = true
				res.Signaled = true
				if timer != nil {
					timer.Stop()
				}
				timerC = nil
				cancelWatcher()
			}
			_ = killRound(sid, tok, opts.RoundsDir, true)
		case <-ctxDone:
			ctxDone = nil
			if !canceled {
				canceled = true
				if timer != nil {
					timer.Stop()
				}
				timerC = nil
				cancelWatcher()
				if errors.Is(ctx.Err(), context.DeadlineExceeded) {
					res.TimedOut = true
				} else {
					res.Signaled = true
				}
			}
			_ = killRound(sid, tok, opts.RoundsDir, true)
		}
	}
	closeEscalation()
	if timer != nil {
		timer.Stop()
	}
	cancelWatcher()

	code := 0
	if waitErr != nil {
		var ee *exec.ExitError
		if errors.As(waitErr, &ee) {
			if ws, ok := ee.Sys().(syscall.WaitStatus); ok {
				if ws.Signaled() {
					code = 128 + int(ws.Signal())
				} else {
					code = ws.ExitStatus()
				}
			} else {
				code = ee.ExitCode()
			}
		} else {
			code = 1
		}
	}
	if res.Signaled {
		code = 143
	} else if res.TimedOut {
		code = 124
	}
	res.ExitCode = code
	res.Extensions = extensions

	_ = killRound(sid, tok, opts.RoundsDir, true)
	if opts.LockDir != "" {
		_ = os.Remove(filepath.Join(opts.LockDir, "round"))
	}
	if markerPath != "" {
		_ = os.Remove(markerPath)
	}
	return res, nil
}

// [INPUT]: 依赖 os/exec Git 命令调用、internal/store 的 TryMutex 原子锁与 ParseKV 键值解析器
// [OUTPUT]: 提供 Create、ReadInfo、PreflightOne、LandOne、CleanupOne、DropCleanup 等隔离 Worktree 创建、仓级合并锁着陆、landed_sha 落盘、缺失目录自愈与 cleaned 原子标记接口
// [POS]: internal/gitwt 的 Git 工作树生命周期实现层，支撑 fork/spawn/discuss 隔离并发编码与 merge 合入
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package gitwt

import (
	"bytes"
	"crypto/sha1"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/exposir/agent-peer/internal/store"
)

var (
	slugUnsafeRe   = regexp.MustCompile(`[^A-Za-z0-9._-]+`)
	repoMergeMuMap sync.Map // map[string]chan struct{} (capacity-1 semaphore per lockDir)
)

func repoInProcSem(lockDir string) chan struct{} {
	if existing, ok := repoMergeMuMap.Load(lockDir); ok {
		return existing.(chan struct{})
	}
	sem := make(chan struct{}, 1)
	actual, _ := repoMergeMuMap.LoadOrStore(lockDir, sem)
	return actual.(chan struct{})
}

// ReadInfo parses $branchDir/worktree metadata (missing fields yield empty strings).
func ReadInfo(branchDir string) WorktreeInfo {
	m := store.ParseKV(filepath.Join(branchDir, "worktree"))
	return WorktreeInfo{
		Path:      m["path"],
		Branch:    m["branch"],
		Repo:      m["repo"],
		BaseRef:   m["base_ref"],
		BaseSHA:   m["base_sha"],
		Cleaned:   m["cleaned"],
		LandedSHA: m["landed_sha"],
	}
}

// RepoSlug returns "<sanitized-basename>-<8 hex>" matching peer.sh:wt_repo_slug.
// Note: peer.sh hashes the resolved real path with SHA-1 (first 8 hex chars).
func RepoSlug(repoRoot string) string {
	p := repoRoot
	if real, err := filepath.EvalSymlinks(p); err == nil {
		p = real
	} else if abs, err := filepath.Abs(p); err == nil {
		p = abs
	}
	base := slugUnsafeRe.ReplaceAllString(filepath.Base(p), "-")
	base = strings.Trim(base, "-.")
	if base == "" {
		base = "repo"
	}
	sum := sha1.Sum([]byte(p))
	return base + "-" + hex.EncodeToString(sum[:])[:8]
}

func nowString() string {
	return time.Now().Format("2006-01-02 15:04:05 MST")
}

func gitRun(dir string, args ...string) (string, error) {
	cmd := exec.Command("git", append([]string{"-C", dir, "-c", "core.quotepath=false"}, args...)...)
	var out bytes.Buffer
	cmd.Stdout = &out
	err := cmd.Run()
	return out.String(), err
}

func gitRunCombined(dir string, args ...string) (string, error) {
	cmd := exec.Command("git", append([]string{"-C", dir, "-c", "core.quotepath=false"}, args...)...)
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func countNonEmptyLines(out string) int {
	out = strings.TrimRight(out, "\n")
	if out == "" {
		return 0
	}
	n := 0
	for _, ln := range strings.Split(out, "\n") {
		if ln != "" {
			n++
		}
	}
	return n
}

func dirtyCount(dir string) int {
	out, _ := gitRun(dir, "status", "--porcelain")
	return countNonEmptyLines(out)
}

// aheadCount returns `git rev-list --count HEAD..<branch>`, falling back to fallback on any error.
func aheadCount(repo, branch string, fallback string) string {
	out, err := gitRun(repo, "rev-list", "--count", "HEAD.."+branch)
	if err != nil {
		return fallback
	}
	v := strings.TrimSpace(out)
	if v == "" {
		return fallback
	}
	return v
}

func isNonNegInt(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

// mergeCheck mirrors peer.sh:wt_merge_check: runs `git merge-tree --write-tree HEAD <branch>`.
// Returns (conflictLines, ok); ok=false means the merge would conflict.
func mergeCheck(repo, branch string) (string, bool) {
	out, err := gitRunCombined(repo, "merge-tree", "--write-tree", "HEAD", branch)
	if err == nil {
		return "", true
	}
	var lines []string
	for _, ln := range strings.Split(out, "\n") {
		if strings.HasPrefix(ln, "CONFLICT ") {
			lines = append(lines, ln)
		}
	}
	return strings.Join(lines, "\n"), false
}

// Create allocates a non-colliding peer/<branch>[-N] branch, adds a managed worktree under
// $PEER_HOME/worktrees/<slug>/<branch>, and writes $branchDir/worktree metadata.
func Create(cfg *store.Config, branch, repoRoot, baseRef string) (WorktreeInfo, error) {
	if baseRef == "" {
		baseRef = "HEAD"
	}
	if _, err := gitRun(repoRoot, "rev-parse", "--git-dir"); err != nil {
		return WorktreeInfo{}, fmt.Errorf("--worktree 只能在 git 仓库里使用：%s", repoRoot)
	}
	baseSHA, err := gitRun(repoRoot, "rev-parse", "--verify", baseRef+"^{commit}")
	if err != nil {
		return WorktreeInfo{}, fmt.Errorf("无效的 --base 引用：%s", baseRef)
	}
	baseSHA = strings.TrimSpace(baseSHA)

	slug := RepoSlug(repoRoot)
	wtDir := filepath.Join(cfg.WorktreesDir(), slug, branch)
	wtBranch := "peer/" + branch
	i := 1
	for {
		if _, err := gitRun(repoRoot, "show-ref", "--verify", "--quiet", "refs/heads/"+wtBranch); err != nil {
			break
		}
		i++
		wtBranch = fmt.Sprintf("peer/%s-%d", branch, i)
	}
	if err := os.MkdirAll(filepath.Dir(wtDir), 0o755); err != nil {
		return WorktreeInfo{}, fmt.Errorf("创建 worktree 失败：%s", wtDir)
	}
	if _, err := gitRun(repoRoot, "worktree", "add", "-b", wtBranch, wtDir, baseSHA); err != nil {
		return WorktreeInfo{}, fmt.Errorf("创建 worktree 失败：%s", wtDir)
	}

	branchDir := cfg.TopicDir(branch)
	content := fmt.Sprintf("path=%s\nbranch=%s\nrepo=%s\nbase_ref=%s\nbase_sha=%s\n",
		wtDir, wtBranch, repoRoot, baseRef, baseSHA)
	if err := os.MkdirAll(branchDir, 0o755); err != nil {
		return WorktreeInfo{}, err
	}
	if err := os.WriteFile(filepath.Join(branchDir, "worktree"), []byte(content), 0o644); err != nil {
		return WorktreeInfo{}, err
	}
	return WorktreeInfo{
		Path:    wtDir,
		Branch:  wtBranch,
		Repo:    repoRoot,
		BaseRef: baseRef,
		BaseSHA: baseSHA,
	}, nil
}

// PreflightOne mirrors peer.sh:wt_preflight_one.
// out is the exact user-facing report; err is non-nil (return code 1 semantics) when the
// worktree is missing, dirty, or would conflict.
func PreflightOne(branchDir string) (string, error) {
	b := filepath.Base(filepath.Clean(branchDir))
	wtFile := filepath.Join(branchDir, "worktree")
	if _, err := os.Stat(wtFile); err != nil {
		return fmt.Sprintf("分支 %s：无托管 worktree（常规分支）\n", b), nil
	}
	info := ReadInfo(branchDir)
	if info.Cleaned != "" {
		return fmt.Sprintf("分支 %s：worktree 已清理（%s）\n", b, info.Cleaned), nil
	}
	if st, err := os.Stat(info.Path); err != nil || !st.IsDir() {
		return fmt.Sprintf("分支 %s：worktree 目录已不存在（%s）\n", b, info.Path),
			fmt.Errorf("分支 %s 的 worktree 目录已不存在（%s）", b, info.Path)
	}

	dirty := dirtyCount(info.Path)
	ahead := aheadCount(info.Repo, info.Branch, "0")
	conflicts := ""
	bad := false
	if dirty > 0 {
		bad = true
	}
	if isNonNegInt(ahead) && ahead != "0" {
		var ok bool
		conflicts, ok = mergeCheck(info.Repo, info.Branch)
		if !ok {
			bad = true
		}
	}

	check := "clean"
	if bad {
		check = "blocked"
	}
	var sb strings.Builder
	fmt.Fprintf(&sb, "分支 %s：branch=%s ahead=%s dirty=%d check=%s\n", b, info.Branch, ahead, dirty, check)
	if dirty > 0 {
		sb.WriteString("  未提交改动（先让该分支提交或清理）：\n")
		if out, err := gitRun(info.Path, "status", "--short"); err == nil {
			lines := strings.Split(strings.TrimRight(out, "\n"), "\n")
			for i, ln := range lines {
				if i >= 15 {
					break
				}
				if ln == "" && len(lines) == 1 {
					break
				}
				sb.WriteString("    " + ln + "\n")
			}
		}
	}
	if conflicts != "" {
		sb.WriteString("  预计合并冲突：\n")
		for _, ln := range strings.Split(conflicts, "\n") {
			sb.WriteString("    " + ln + "\n")
		}
	}
	out := sb.String()
	if bad {
		return out, fmt.Errorf("分支 %s 未通过合入预检", b)
	}
	return out, nil
}

// repoLockHash returns the stable hash of the canonical repo root.
func repoLockHash(repoRoot string) string {
	p := repoRoot
	if real, err := filepath.EvalSymlinks(p); err == nil {
		p = real
	}
	if abs, err := filepath.Abs(p); err == nil {
		p = abs
	}
	sum := sha1.Sum([]byte(p))
	return hex.EncodeToString(sum[:])[:12]
}

// repoMergeLockDir returns the repo-wide merge lock directory: a repoRoot hash
// placed inside the repository's git common dir.
func repoMergeLockDir(repoRoot string) string {
	base := ""
	if out, err := gitRun(repoRoot, "rev-parse", "--git-common-dir"); err == nil {
		p := strings.TrimSpace(out)
		if p != "" {
			if !filepath.IsAbs(p) {
				p = filepath.Join(repoRoot, p)
			}
			base = p
		}
	}
	if base == "" {
		if st, err := os.Stat(filepath.Join(repoRoot, ".git")); err == nil && st.IsDir() {
			base = filepath.Join(repoRoot, ".git")
		} else {
			base = os.TempDir()
		}
	}
	return filepath.Join(base, "peer-merge-"+repoLockHash(repoRoot))
}

// acquireRepoMergeLock serializes LandOne across goroutines and processes for the
// same repository. It pairs an in-process per-repo semaphore with an atomic mkdir
// lock directory (dead-owner takeover via store.TryMutex) under PEER_MERGE_LOCK_WAIT.
func acquireRepoMergeLock(repoRoot string) (func(), error) {
	lockDir := repoMergeLockDir(repoRoot)
	waitSec := 60
	if raw := strings.TrimSpace(os.Getenv("PEER_MERGE_LOCK_WAIT")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n >= 0 {
			waitSec = n
		}
	}
	deadline := time.Now().Add(time.Duration(waitSec) * time.Second)
	sem := repoInProcSem(lockDir)
	announced := false
	for {
		select {
		case sem <- struct{}{}:
			goto acquiredInProc
		default:
		}
		if !time.Now().Before(deadline) {
			return nil, fmt.Errorf("等待仓库合并锁超时（%s 仍被占用）", lockDir)
		}
		if !announced {
			fmt.Fprintf(os.Stderr, "[peer] 同一仓库正在合并其他分支，排队等待（最多 %d 秒）\n", waitSec)
			announced = true
		}
		time.Sleep(25 * time.Millisecond)
	}
acquiredInProc:
	for {
		if store.TryMutex(lockDir, os.Stderr) {
			return func() {
				_ = os.RemoveAll(lockDir)
				<-sem
			}, nil
		}
		if !time.Now().Before(deadline) {
			<-sem
			return nil, fmt.Errorf("等待仓库合并锁超时（%s 仍被占用）", lockDir)
		}
		if !announced {
			fmt.Fprintf(os.Stderr, "[peer] 同一仓库正在合并其他分支，排队等待（最多 %d 秒）\n", waitSec)
			announced = true
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func pruneWorktrees(repoRoot string) {
	if repoRoot == "" {
		return
	}
	_, _ = gitRun(repoRoot, "worktree", "prune")
}

// LandOne mirrors peer.sh:wt_land_one: acquires the branch-dir mutex and the
// repo-wide merge lock, re-validates cleanliness, conflict-checks and merges
// with --no-ff into the main repo, removes the worktree and branch, prunes
// stale worktree metadata, and appends cleaned=<now> to $branchDir/worktree.
// Returned errors are the exact message to print after "peer: " (die convention).
func LandOne(branchDir string) error {
	b := filepath.Base(filepath.Clean(branchDir))
	lockDir := filepath.Join(branchDir, "lock")
	if !store.TryMutex(lockDir, os.Stderr) {
		return fmt.Errorf("分支 %s 还有轮次在进行，等它结束再合并", b)
	}
	defer os.RemoveAll(lockDir)

	if _, err := os.Stat(filepath.Join(branchDir, "worktree")); err != nil {
		return nil
	}
	info := ReadInfo(branchDir)
	if info.Cleaned != "" {
		return nil
	}
	if st, err := os.Stat(info.Path); err != nil || !st.IsDir() {
		return fmt.Errorf("分支 %s 的 worktree 目录不存在：%s", b, info.Path)
	}

	unlockRepo, err := acquireRepoMergeLock(info.Repo)
	if err != nil {
		return err
	}
	defer unlockRepo()

	dirty := dirtyCount(info.Path)
	if dirty != 0 {
		return fmt.Errorf("分支 %s 的 worktree（%s）还有 %d 个未提交文件；先用 ask %s 让它提交或清理后再 --land",
			b, info.Path, dirty, b)
	}
	mainOut, _ := gitRun(info.Repo, "status", "--porcelain", "--untracked-files=no")
	mainDirty := countNonEmptyLines(mainOut)
	if mainDirty != 0 {
		return fmt.Errorf("主仓库（%s）有 %d 个未提交的已跟踪改动；先清理主工作树再 --land", info.Repo, mainDirty)
	}

	ahead := aheadCount(info.Repo, info.Branch, "0")
	headSHA := ""
	if out, err := gitRun(info.Repo, "rev-parse", "refs/heads/"+info.Branch); err == nil {
		headSHA = strings.TrimSpace(out)
	}
	if isNonNegInt(ahead) && ahead != "0" {
		conflicts, ok := mergeCheck(info.Repo, info.Branch)
		if !ok {
			var sb strings.Builder
			fmt.Fprintf(&sb, "分支 %s（%s）合入主仓库会冲突，未改动主工作树：", b, info.Branch)
			for _, ln := range strings.Split(conflicts, "\n") {
				if ln == "" {
					continue
				}
				sb.WriteString("\n  " + ln)
			}
			sb.WriteString("\npeer: 可用 ask " + b + " 让该持久化分支先基于最新主干解冲突")
			return errors.New(sb.String())
		}
		if _, err := gitRun(info.Repo, "merge", "--no-ff", info.Branch, "-m", "peer: merge "+info.Branch); err != nil {
			return fmt.Errorf("合入分支 %s 失败", info.Branch)
		}
	}
	if headSHA != "" {
		if err := MarkLanded(branchDir, headSHA); err != nil {
			return fmt.Errorf("记录合并提交失败：%v", err)
		}
	}

	if _, err := gitRun(info.Repo, "worktree", "remove", info.Path); err != nil {
		return fmt.Errorf("移除 worktree 失败：%s", info.Path)
	}
	if _, err := gitRun(info.Repo, "branch", "-d", info.Branch); err != nil {
		if _, refErr := gitRun(info.Repo, "show-ref", "--verify", "--quiet", "refs/heads/"+info.Branch); refErr == nil {
			return fmt.Errorf("删除已合入分支 %s 失败：%v", info.Branch, err)
		}
	}
	pruneWorktrees(info.Repo)
	if err := MarkCleaned(branchDir, ""); err != nil {
		return err
	}
	fmt.Fprintf(os.Stderr, "[peer] 已合入 %s（%s 提交）并清理 worktree（%s）\n", info.Branch, ahead, info.Path)
	return nil
}

// CleanupOne mirrors peer.sh:wt_cleanup_if_safe.
// Only removes the worktree/branch when dirty==0 && ahead==0; otherwise keeps it and prints a hint.
func CleanupOne(branchDir string) error {
	b := filepath.Base(filepath.Clean(branchDir))
	if _, err := os.Stat(filepath.Join(branchDir, "worktree")); err != nil {
		return nil
	}
	insp := Inspect(branchDir)
	if insp.State == "none" || insp.State == "cleaned" {
		return nil
	}
	info := insp.Info
	switch insp.State {
	case "unknown":
		return nil
	case "orphaned":
		pruneWorktrees(info.Repo)
		return MarkCleaned(branchDir, "worktree-and-branch-missing")
	case "branch_only":
		pruneWorktrees(info.Repo)
		ahead := aheadCount(info.Repo, info.Branch, "1")
		if ahead != "0" {
			fmt.Fprintf(os.Stderr, "[peer] 保留分支 %s 的 worktree（dirty=0 ahead=%s）：请用 merge --land 合入或 drop --force 放弃\n",
				b, ahead)
			return nil
		}
		if _, err := gitRun(info.Repo, "branch", "-d", info.Branch); err != nil {
			if _, refErr := gitRun(info.Repo, "show-ref", "--verify", "--quiet", "refs/heads/"+info.Branch); refErr == nil {
				return fmt.Errorf("删除分支 %s 失败：%v", info.Branch, err)
			}
		}
		pruneWorktrees(info.Repo)
		return MarkCleaned(branchDir, "worktree-dir-missing")
	}
	dirty := dirtyCount(info.Path)
	ahead := aheadCount(info.Repo, info.Branch, "1")
	if dirty > 0 || ahead != "0" {
		fmt.Fprintf(os.Stderr, "[peer] 保留分支 %s 的 worktree（dirty=%d ahead=%s）：请用 merge --land 合入或 drop --force 放弃\n",
			b, dirty, ahead)
		return nil
	}
	if _, err := gitRun(info.Repo, "worktree", "remove", info.Path); err != nil {
		return nil
	}
	if _, err := gitRun(info.Repo, "branch", "-d", info.Branch); err != nil {
		if _, refErr := gitRun(info.Repo, "show-ref", "--verify", "--quiet", "refs/heads/"+info.Branch); refErr == nil {
			return fmt.Errorf("删除分支 %s 失败：%v", info.Branch, err)
		}
	}
	pruneWorktrees(info.Repo)
	if err := MarkCleaned(branchDir, ""); err != nil {
		return err
	}
	fmt.Fprintf(os.Stderr, "[peer] 已清理分支 %s 的空/已合并 worktree（%s）\n", b, info.Path)
	return nil
}

// DropCleanup mirrors the worktree-cleanup half of peer.sh cmd_drop.
// Refuses when the worktree is dirty or has unmerged commits unless force is true.
func DropCleanup(branchDir string, force bool) error {
	b := filepath.Base(filepath.Clean(branchDir))
	if _, err := os.Stat(filepath.Join(branchDir, "worktree")); err != nil {
		return nil
	}
	insp := Inspect(branchDir)
	if insp.State == "none" || insp.State == "cleaned" {
		return nil
	}
	info := insp.Info
	switch insp.State {
	case "unknown":
		return nil
	case "orphaned":
		pruneWorktrees(info.Repo)
		return MarkCleaned(branchDir, "worktree-and-branch-missing")
	case "branch_only":
		pruneWorktrees(info.Repo)
		ahead := aheadCount(info.Repo, info.Branch, "0")
		if !force && isNonNegInt(ahead) && ahead != "0" {
			return fmt.Errorf("分支 %s 的 worktree 有未提交改动（0）或未合并提交（%s）；确认丢弃请加 --force",
				b, ahead)
		}
		flag := "-d"
		if force {
			flag = "-D"
		}
		if _, err := gitRun(info.Repo, "branch", flag, info.Branch); err != nil {
			if _, refErr := gitRun(info.Repo, "show-ref", "--verify", "--quiet", "refs/heads/"+info.Branch); refErr == nil {
				return fmt.Errorf("删除分支 %s 失败：%v", info.Branch, err)
			}
		}
		pruneWorktrees(info.Repo)
		return MarkCleaned(branchDir, "worktree-dir-missing")
	}
	dirty := dirtyCount(info.Path)
	ahead := aheadCount(info.Repo, info.Branch, "0")
	if !force && (dirty > 0 || (isNonNegInt(ahead) && ahead != "0")) {
		return fmt.Errorf("分支 %s 的 worktree 有未提交改动（%d）或未合并提交（%s）；确认丢弃请加 --force",
			b, dirty, ahead)
	}
	args := []string{"worktree", "remove"}
	if force {
		args = append(args, "--force")
	}
	args = append(args, info.Path)
	if _, err := gitRun(info.Repo, args...); err != nil {
		return fmt.Errorf("移除 worktree 失败：%s", info.Path)
	}
	if force {
		_, _ = gitRun(info.Repo, "branch", "-D", info.Branch)
	} else {
		_, _ = gitRun(info.Repo, "branch", "-d", info.Branch)
	}
	pruneWorktrees(info.Repo)
	if err := MarkCleaned(branchDir, ""); err != nil {
		return err
	}
	return nil
}

// ProtectCheck mirrors the inline Python check in peer.sh cmd_verify.
// It collects `git diff --name-only <baseRef>` plus untracked files and returns sorted paths
// that fall inside any protected spec, using filepath.Rel boundary semantics (so "tests" does
// not match "tests-backup/...").
func ProtectCheck(cwd, baseRef string, protectSpecs []string) ([]string, error) {
	if baseRef == "" {
		baseRef = "HEAD"
	}
	var prot []string
	for _, spec := range protectSpecs {
		for _, p := range strings.Split(spec, ",") {
			p = strings.TrimSpace(p)
			p = strings.TrimRight(p, "/")
			if p == "" {
				continue
			}
			prot = append(prot, filepath.Clean(p))
		}
	}

	changedSet := map[string]struct{}{}
	collect := func(args ...string) error {
		out, err := gitRun(cwd, args...)
		if err != nil {
			return err
		}
		for _, ln := range strings.Split(out, "\n") {
			ln = strings.TrimSpace(ln)
			if ln != "" {
				changedSet[filepath.Clean(ln)] = struct{}{}
			}
		}
		return nil
	}
	if err := collect("diff", "--name-only", baseRef); err != nil {
		return nil, err
	}
	if err := collect("ls-files", "--others", "--exclude-standard"); err != nil {
		return nil, err
	}

	changed := make([]string, 0, len(changedSet))
	for f := range changedSet {
		changed = append(changed, f)
	}
	sort.Strings(changed)

	var hits []string
	for _, f := range changed {
		for _, p := range prot {
			rel, err := filepath.Rel(p, f)
			if err != nil {
				continue
			}
			if rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)) {
				hits = append(hits, f)
				break
			}
		}
	}
	return hits, nil
}

// DiffForVerify mirrors the diff collection in peer.sh cmd_verify --review:
//   - baseRef != "": diff --stat <baseRef>..HEAD and diff <baseRef>..HEAD
//   - baseRef == "": diff --stat HEAD and diff HEAD
//
// diffBody is truncated to 24000 bytes. Trailing newlines are trimmed like bash $(...).
func DiffForVerify(cwd, baseRef string) (status, stat, diffBody string) {
	if _, err := gitRun(cwd, "rev-parse", "--git-dir"); err != nil {
		return "", "", ""
	}
	if out, err := gitRun(cwd, "status", "--short"); err == nil {
		status = strings.TrimRight(out, "\n")
	}
	var spec string
	if baseRef != "" {
		spec = baseRef + "..HEAD"
	} else {
		spec = "HEAD"
	}
	if out, err := gitRun(cwd, "diff", "--stat", spec); err == nil {
		stat = strings.TrimRight(out, "\n")
	}
	if out, err := gitRun(cwd, "diff", spec); err == nil {
		diffBody = out
	}
	if len(diffBody) > 24000 {
		diffBody = diffBody[:24000]
	}
	diffBody = strings.TrimRight(diffBody, "\n")
	return status, stat, diffBody
}

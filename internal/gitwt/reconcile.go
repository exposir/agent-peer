// [INPUT]: 依赖 os、path/filepath、strings、time 与同包 gitRun/ReadInfo/nowString
// [OUTPUT]: 导出 InspectResult、Inspect、MarkCleaned 与 MarkLanded，统一 worktree 物理状态与原子元数据写入
// [POS]: internal/gitwt 的 worktree 元数据与 Git 物理状态对账层，供生命周期清理与 CLI gc 复用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package gitwt

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// InspectResult reports the authoritative state of a worktree metadata directory.
type InspectResult struct {
	State         string
	Info          WorktreeInfo
	PathExists    bool
	BranchExists  bool
	RepoReachable bool
}

func repoReachable(repo string) bool {
	if repo == "" {
		return false
	}
	if st, err := os.Stat(repo); err != nil || !st.IsDir() {
		return false
	}
	_, err := gitRun(repo, "rev-parse", "--git-dir")
	return err == nil
}

// Inspect classifies worktree metadata against physical directory and Git branch truth.
func Inspect(branchDir string) InspectResult {
	res := InspectResult{State: "none"}
	wtFile := filepath.Join(branchDir, "worktree")
	if _, err := os.Stat(wtFile); err != nil {
		return res
	}
	res.Info = ReadInfo(branchDir)
	if res.Info.Cleaned != "" {
		res.State = "cleaned"
		return res
	}
	if res.Info.Path != "" {
		if st, err := os.Stat(res.Info.Path); err == nil && st.IsDir() {
			res.PathExists = true
		}
	}
	res.RepoReachable = repoReachable(res.Info.Repo)
	if res.PathExists {
		res.State = "pending"
		return res
	}
	if !res.RepoReachable {
		res.State = "unknown"
		return res
	}
	if res.Info.Branch != "" {
		if _, err := gitRun(res.Info.Repo, "show-ref", "--verify", "--quiet", "refs/heads/"+res.Info.Branch); err == nil {
			res.BranchExists = true
		}
	}
	if res.BranchExists {
		res.State = "branch_only"
		return res
	}
	res.State = "orphaned"
	return res
}

func atomicRewrite(path string, data []byte, perm os.FileMode) error {
	tmp := fmt.Sprintf("%s.tmp.%d.%d", path, os.Getpid(), time.Now().UnixNano())
	if err := os.WriteFile(tmp, data, perm); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func hasKVKey(content, key string) bool {
	for _, line := range strings.Split(content, "\n") {
		if strings.HasPrefix(line, key+"=") {
			return true
		}
	}
	return false
}

// MarkCleaned atomically appends cleaned=<now> plus an optional reason while preserving metadata.
func MarkCleaned(branchDir, reason string) error {
	path := filepath.Join(branchDir, "worktree")
	raw, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	content := string(raw)
	if hasKVKey(content, "cleaned") {
		return nil
	}
	if content != "" && !strings.HasSuffix(content, "\n") {
		content += "\n"
	}
	content += "cleaned=" + nowString() + "\n"
	if reason != "" {
		content += "cleaned_reason=" + reason + "\n"
	}
	return atomicRewrite(path, []byte(content), 0o644)
}

// MarkLanded atomically records the merged branch tip SHA in worktree metadata.
func MarkLanded(branchDir, sha string) error {
	if sha == "" {
		return nil
	}
	path := filepath.Join(branchDir, "worktree")
	raw, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	lines := strings.Split(strings.TrimRight(string(raw), "\n"), "\n")
	replaced := false
	for i, line := range lines {
		if strings.HasPrefix(line, "landed_sha=") {
			lines[i] = "landed_sha=" + sha
			replaced = true
		}
	}
	if !replaced {
		lines = append(lines, "landed_sha="+sha)
	}
	return atomicRewrite(path, []byte(strings.Join(lines, "\n")+"\n"), 0o644)
}

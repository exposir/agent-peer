// [INPUT]: 依赖标准库 os、path/filepath、strings
// [OUTPUT]: 导出 PhysicalState、PhysicalProbe、ResolveGitDirs、ReadRefSHA、ReadHeadPure、ReadRepoHeadSHA、BranchExistsPure 与 ProbePhysical
// [POS]: pkg/peercore/worktree 的零子进程 .git 元数据解析与五态工作树物理探测真源，供 agent-peer 与 agent-ensemble 复用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package worktree

import (
	"os"
	"path/filepath"
	"strings"
)

// PhysicalState classifies a tracked Git worktree against disk and Git ref truth.
type PhysicalState string

const (
	StateCleaned    PhysicalState = "cleaned"
	StatePending    PhysicalState = "pending"
	StateBranchOnly PhysicalState = "branch_only"
	StateOrphaned   PhysicalState = "orphaned"
	StateUnknown    PhysicalState = "unknown"
)

// PhysicalProbe reports the pure-Go zero-subprocess physical status of a worktree.
type PhysicalProbe struct {
	State         PhysicalState
	PathExists    bool
	BranchExists  bool
	RepoReachable bool
}

// IsHexSHA checks whether s is a 40-char SHA-1 or 64-char SHA-256 hex digest.
func IsHexSHA(s string) bool {
	if len(s) != 40 && len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

// ResolveGitDirs locates the active gitDir (worktree-specific) and commonDir (shared refs/objects)
// in pure Go without spawning git subprocesses.
func ResolveGitDirs(dir string) (gitDir, commonDir string, ok bool) {
	if strings.TrimSpace(dir) == "" {
		return "", "", false
	}
	cur, err := filepath.Abs(dir)
	if err != nil {
		return "", "", false
	}
	for depth := 0; depth < 24; depth++ {
		dotGit := filepath.Join(cur, ".git")
		if st, err := os.Stat(dotGit); err == nil {
			if st.IsDir() {
				gd := dotGit
				cd := resolveCommonDir(gd)
				if _, herr := os.Stat(filepath.Join(gd, "HEAD")); herr == nil {
					return gd, cd, true
				}
			} else if b, rerr := os.ReadFile(dotGit); rerr == nil {
				line := strings.TrimSpace(string(b))
				if strings.HasPrefix(line, "gitdir:") {
					gd := strings.TrimSpace(strings.TrimPrefix(line, "gitdir:"))
					if !filepath.IsAbs(gd) {
						gd = filepath.Clean(filepath.Join(cur, gd))
					}
					cd := resolveCommonDir(gd)
					if _, herr := os.Stat(filepath.Join(gd, "HEAD")); herr == nil {
						return gd, cd, true
					}
				}
			}
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	return "", "", false
}

func resolveCommonDir(gitDir string) string {
	cd := gitDir
	if b, err := os.ReadFile(filepath.Join(gitDir, "commondir")); err == nil {
		rel := strings.TrimSpace(string(b))
		if rel != "" {
			if !filepath.IsAbs(rel) {
				rel = filepath.Clean(filepath.Join(gitDir, rel))
			}
			cd = rel
		}
	}
	return cd
}

// ReadRefSHA resolves a symbolic or direct Git ref (loose or packed-refs) in pure Go.
func ReadRefSHA(commonDir, ref string) string {
	curRef := strings.TrimSpace(ref)
	for hop := 0; hop < 5 && curRef != ""; hop++ {
		if IsHexSHA(curRef) {
			return strings.ToLower(curRef)
		}
		if strings.HasPrefix(curRef, "/") || strings.Contains(curRef, "\\") || hasDotDotSegment(curRef) {
			return ""
		}
		loosePath := filepath.Join(commonDir, filepath.FromSlash(curRef))
		if b, err := os.ReadFile(loosePath); err == nil {
			val := strings.TrimSpace(string(b))
			if strings.HasPrefix(val, "ref:") {
				curRef = strings.TrimSpace(strings.TrimPrefix(val, "ref:"))
				continue
			}
			if IsHexSHA(val) {
				return strings.ToLower(val)
			}
		}
		if pb, err := os.ReadFile(filepath.Join(commonDir, "packed-refs")); err == nil {
			for _, line := range strings.Split(string(pb), "\n") {
				line = strings.TrimSpace(line)
				if line == "" || line[0] == '#' || line[0] == '^' {
					continue
				}
				sha, name, found := strings.Cut(line, " ")
				if found && strings.TrimSpace(name) == curRef && IsHexSHA(sha) {
					return strings.ToLower(sha)
				}
			}
		}
		break
	}
	return ""
}

func hasDotDotSegment(ref string) bool {
	for _, seg := range strings.Split(ref, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

// ReadHeadPure resolves a directory's HEAD symref, commit SHA, and commonDir in pure Go.
func ReadHeadPure(dir string) (symRef, sha, commonDir string, ok bool) {
	gd, cd, found := ResolveGitDirs(dir)
	if !found {
		return "", "", "", false
	}
	b, err := os.ReadFile(filepath.Join(gd, "HEAD"))
	if err != nil {
		return "", "", cd, false
	}
	val := strings.TrimSpace(string(b))
	if strings.HasPrefix(val, "ref:") {
		sym := strings.TrimSpace(strings.TrimPrefix(val, "ref:"))
		return sym, ReadRefSHA(cd, sym), cd, true
	}
	if IsHexSHA(val) {
		return "", strings.ToLower(val), cd, true
	}
	return "", "", cd, true
}

// ReadRepoHeadSHA resolves a Git repository's HEAD commit SHA in pure Go (~10µs).
func ReadRepoHeadSHA(repoRoot string) string {
	_, sha, _, ok := ReadHeadPure(repoRoot)
	if !ok {
		return ""
	}
	return sha
}

// BranchExistsPure reports whether refs/heads/<branch> exists in commonDir (loose or packed).
func BranchExistsPure(commonDir, branch string) bool {
	branch = strings.TrimSpace(branch)
	if commonDir == "" || branch == "" {
		return false
	}
	return ReadRefSHA(commonDir, "refs/heads/"+branch) != ""
}

// ProbePhysical classifies a worktree's physical five-state truth in pure Go without spawning git.
func ProbePhysical(repoRoot, worktreePath, branchName string, markedCleaned bool) PhysicalProbe {
	res := PhysicalProbe{}
	if markedCleaned {
		res.State = StateCleaned
		return res
	}
	if worktreePath != "" {
		if st, err := os.Stat(worktreePath); err == nil && st.IsDir() {
			res.PathExists = true
		}
	}
	_, commonDir, reachable := ResolveGitDirs(repoRoot)
	res.RepoReachable = reachable
	if res.PathExists {
		res.State = StatePending
		return res
	}
	if !res.RepoReachable {
		res.State = StateUnknown
		return res
	}
	if branchName != "" && BranchExistsPure(commonDir, branchName) {
		res.BranchExists = true
		res.State = StateBranchOnly
		return res
	}
	res.State = StateOrphaned
	return res
}

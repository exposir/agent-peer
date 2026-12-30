// [INPUT]: 依赖标准库 context、fmt、os/exec、path/filepath、strings 与 pkg/peercore/worktree 的纯 Go Git 引用解析器
// [OUTPUT]: 导出 DefaultProtectedPaths、ProtectedBranchNames、StrippedEnvKeys、RefSnapshot、StripEnv、CheckChangedFiles、SnapshotProtectedRefs 与 VerifyAndRestoreProtectedRefs
// [POS]: pkg/peercore/safety 的四层硬外墙内核，提供主分支零子进程快照回滚、受保护路径核验与外发凭证剥离，供 agent-peer 与 agent-ensemble 复用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package safety

import (
	"context"
	"fmt"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/exposir/agent-peer/pkg/peercore/worktree"
)

// DefaultProtectedPaths are verified out-of-band after writable worker turns.
var DefaultProtectedPaths = []string{
	".peer",
	".ensemble",
	".git/hooks",
	".git/config",
	".env",
	".env.local",
	"secrets/",
}

// ProtectedBranchNames are protected against unauthorized movement or deletion by isolated workers.
var ProtectedBranchNames = []string{"main", "master", "prod", "production"}

// StrippedEnvKeys are external-write, git-push, and cloud credentials removed when secret stripping is enabled.
var StrippedEnvKeys = []string{
	"GITHUB_TOKEN",
	"GH_TOKEN",
	"GITLAB_TOKEN",
	"GIT_ASKPASS",
	"SSH_ASKPASS",
	"SSH_AUTH_SOCK",
	"SSH_AGENT_PID",
	"AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_SESSION_TOKEN",
	"CLOUDFLARE_API_TOKEN",
	"VERCEL_TOKEN",
	"FLY_API_TOKEN",
	"NPM_TOKEN",
	"PYPI_API_TOKEN",
	"DOCKER_PASSWORD",
	"DOCKER_AUTH_CONFIG",
	"ALIYUN_ACCESS_KEY_ID",
	"ALIYUN_ACCESS_KEY_SECRET",
	"ALIBABA_CLOUD_ACCESS_KEY_ID",
	"ALIBABA_CLOUD_ACCESS_KEY_SECRET",
	"GIT_CONFIG_COUNT",
	"GIT_CONFIG_KEY_0",
	"GIT_CONFIG_VALUE_0",
	"GIT_CONFIG_KEY_1",
	"GIT_CONFIG_VALUE_1",
	"GIT_CONFIG_KEY_2",
	"GIT_CONFIG_VALUE_2",
	"GIT_CONFIG_KEY_3",
	"GIT_CONFIG_VALUE_3",
	"GIT_CONFIG_KEY_4",
	"GIT_CONFIG_VALUE_4",
	"GIT_CONFIG_KEY_5",
	"GIT_CONFIG_VALUE_5",
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_COMMON_DIR",
	"GIT_PREFIX",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
}

// RefSnapshot records pure-Go SHA snapshots of protected branches before a worker runs.
type RefSnapshot struct {
	RepoRoot  string
	CommonDir string
	Refs      map[string]string
}

// StripEnv removes StrippedEnvKeys plus any extraDrop keys from baseEnv.
func StripEnv(baseEnv []string, extraDrop ...string) []string {
	drop := make(map[string]struct{}, len(StrippedEnvKeys)+len(extraDrop))
	for _, k := range StrippedEnvKeys {
		drop[k] = struct{}{}
	}
	for _, k := range extraDrop {
		if k != "" {
			drop[k] = struct{}{}
		}
	}
	out := make([]string, 0, len(baseEnv))
	for _, kv := range baseEnv {
		k, _, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}
		if _, blocked := drop[k]; blocked {
			continue
		}
		out = append(out, kv)
	}
	return out
}

// CheckChangedFiles returns changed file paths that violate DefaultProtectedPaths,
// extraProtected rules, or homeDir.
func CheckChangedFiles(changedFiles, extraProtected []string, homeDir string) []string {
	rules := make([]string, 0, len(DefaultProtectedPaths)+len(extraProtected))
	rules = append(rules, DefaultProtectedPaths...)
	rules = append(rules, extraProtected...)

	cleanHome := ""
	if strings.TrimSpace(homeDir) != "" {
		cleanHome = filepath.ToSlash(filepath.Clean(homeDir))
	}

	seen := make(map[string]bool)
	var violations []string
	for _, raw := range changedFiles {
		clean := filepath.ToSlash(filepath.Clean(strings.TrimSpace(raw)))
		if clean == "" || clean == "." {
			continue
		}
		if cleanHome != "" && (clean == cleanHome || strings.HasPrefix(clean, cleanHome+"/")) {
			if !seen[clean] {
				seen[clean] = true
				violations = append(violations, clean)
			}
			continue
		}
		for _, r := range rules {
			rc := filepath.ToSlash(strings.TrimSpace(r))
			rcTrim := strings.TrimSuffix(rc, "/")
			if rcTrim == "" {
				continue
			}
			matched := false
			if strings.HasSuffix(rc, "/") {
				matched = clean == rcTrim || strings.HasPrefix(clean, rcTrim+"/") || strings.Contains(clean, "/"+rcTrim+"/") || strings.HasSuffix(clean, "/"+rcTrim)
			} else {
				matched = clean == rcTrim || strings.HasPrefix(clean, rcTrim+"/") || strings.HasSuffix(clean, "/"+rcTrim) || strings.Contains(clean, "/"+rcTrim+"/")
			}
			if matched {
				if !seen[clean] {
					seen[clean] = true
					violations = append(violations, clean)
				}
				break
			}
		}
	}
	return violations
}

// SnapshotProtectedRefs captures protected branch SHAs and host HEAD in pure Go (~10µs).
func SnapshotProtectedRefs(repoRoot string) *RefSnapshot {
	if strings.TrimSpace(repoRoot) == "" {
		return nil
	}
	symRef, headSHA, commonDir, ok := worktree.ReadHeadPure(repoRoot)
	if !ok || commonDir == "" {
		return nil
	}
	refs := make(map[string]string, len(ProtectedBranchNames)+1)
	for _, name := range ProtectedBranchNames {
		full := "refs/heads/" + name
		if sha := worktree.ReadRefSHA(commonDir, full); sha != "" {
			refs[full] = sha
		}
	}
	if strings.HasPrefix(symRef, "refs/heads/") && headSHA != "" {
		refs[symRef] = headSHA
	}
	if len(refs) == 0 {
		return nil
	}
	return &RefSnapshot{
		RepoRoot:  repoRoot,
		CommonDir: commonDir,
		Refs:      refs,
	}
}

// VerifyAndRestoreProtectedRefs checks snapshotted branches in pure Go and restores
// any branch that moved or vanished using `git update-ref`.
func VerifyAndRestoreProtectedRefs(ctx context.Context, snap *RefSnapshot) []string {
	if snap == nil || len(snap.Refs) == 0 || snap.CommonDir == "" {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	keys := make([]string, 0, len(snap.Refs))
	for ref := range snap.Refs {
		keys = append(keys, ref)
	}
	sort.Strings(keys)

	var violations []string
	for _, ref := range keys {
		wantSHA := snap.Refs[ref]
		gotSHA := worktree.ReadRefSHA(snap.CommonDir, ref)
		if gotSHA == wantSHA {
			continue
		}
		restoreCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		cmd := exec.CommandContext(restoreCtx, "git", "-C", snap.RepoRoot, "update-ref", "--no-deref", ref, wantSHA)
		restoreNote := "restored"
		if err := cmd.Run(); err != nil {
			restoreNote = "restore failed: " + err.Error()
		}
		cancel()
		shortWant := wantSHA
		if len(shortWant) > 10 {
			shortWant = shortWant[:10]
		}
		shortGot := gotSHA
		if shortGot == "" {
			shortGot = "<deleted>"
		} else if len(shortGot) > 10 {
			shortGot = shortGot[:10]
		}
		violations = append(violations, fmt.Sprintf("%s moved %s -> %s (%s)", ref, shortWant, shortGot, restoreNote))
	}
	return violations
}

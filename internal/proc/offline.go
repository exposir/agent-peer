// [INPUT]: 依赖标准库 os/filepath/strings 与同包 setEnv 环境变量写入辅助
// [OUTPUT]: 提供 EnvOpts、EnsureOfflineBin、BuildChildEnv 与 VerifyEnv 子进程环境构造器
// [POS]: internal/proc 的子进程环境变量与离线网络隔离层，被 internal/cmd 与 internal/board 调用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package proc

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

var offlineStubCMDs = []string{"curl", "wget", "search-router", "fetch", "ssh", "nc"}

// EnvOpts configures the environment injected into an agent child process.
type EnvOpts struct {
	Bin        string // PEER_BIN
	RootTopic  string // PEER_ROOT_TOPIC
	Topic      string // PEER_TOPIC
	Readonly   bool   // PEER_READONLY=1 when true, empty otherwise
	Offline    bool
	OfflineBin string // directory from EnsureOfflineBin
	PeerHome   string // fallback to derive $PeerHome/offline-bin when OfflineBin empty
}

// EnsureOfflineBin creates stub commands blocking network-enabled CLI tools
// under $peerHome/offline-bin, mirroring peer.sh ensure_offline_bin().
func EnsureOfflineBin(peerHome string) (string, error) {
	dir := filepath.Join(peerHome, "offline-bin")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	for _, cmd := range offlineStubCMDs {
		p := filepath.Join(dir, cmd)
		if st, err := os.Stat(p); err == nil && st.Mode().IsRegular() && st.Mode()&0o111 != 0 {
			continue
		}
		script := fmt.Sprintf("#!/usr/bin/env bash\necho \"peer --offline: %s disabled\" >&2\nexit 1\n", cmd)
		if err := os.WriteFile(p, []byte(script), 0o755); err != nil {
			return "", err
		}
		if err := os.Chmod(p, 0o755); err != nil {
			return "", err
		}
	}
	return dir, nil
}

func envKey(entry string) (string, string, bool) {
	k, v, ok := strings.Cut(entry, "=")
	return k, v, ok
}

func unsetEnvKeys(env []string, keys ...string) []string {
	drop := make(map[string]bool, len(keys))
	for _, k := range keys {
		drop[k] = true
	}
	out := make([]string, 0, len(env))
	for _, kv := range env {
		k, _, ok := envKey(kv)
		if ok && drop[k] {
			continue
		}
		out = append(out, kv)
	}
	return out
}

func envLookup(env []string, key string) (string, bool) {
	val, found := "", false
	for _, kv := range env {
		if k, v, ok := envKey(kv); ok && k == key {
			val, found = v, true
		}
	}
	return val, found
}

// BuildChildEnv mirrors peer.sh cmd_ask env setup: unset PASEO_* routing vars,
// inject PEER_BIN/PEER_ROOT_TOPIC/PEER_TOPIC/PEER_READONLY, and for --offline
// prepend offline-bin to PATH while pointing proxies at a dead local port.
func BuildChildEnv(base []string, opts EnvOpts) []string {
	env := make([]string, 0, len(base)+14)
	env = append(env, base...)
	env = unsetEnvKeys(env, "PASEO_AGENT_ID", "PASEO_WORKSPACE_ID", "PASEO_AGENT_CWD")

	if opts.Offline {
		obin := opts.OfflineBin
		if obin == "" && opts.PeerHome != "" {
			obin = filepath.Join(opts.PeerHome, "offline-bin")
		}
		if obin != "" {
			oldPath, ok := envLookup(env, "PATH")
			if !ok {
				oldPath = os.Getenv("PATH")
			}
			env = setEnv(env, "PATH", obin+":"+oldPath)
		}
		const deadProxy = "http://127.0.0.1:1"
		for _, k := range []string{"http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY"} {
			env = setEnv(env, k, deadProxy)
		}
		for _, k := range []string{"NO_PROXY", "no_proxy"} {
			env = setEnv(env, k, "127.0.0.1,localhost")
		}
	}

	readonly := ""
	if opts.Readonly {
		readonly = "1"
	}
	env = setEnv(env, "PEER_BIN", opts.Bin)
	env = setEnv(env, "PEER_ROOT_TOPIC", opts.RootTopic)
	env = setEnv(env, "PEER_TOPIC", opts.Topic)
	env = setEnv(env, "PEER_READONLY", readonly)
	return env
}

// VerifyEnv builds a clean subprocess environment for verify commands, suppressing
// Python bytecode artifacts so git worktree dirty checks stay deterministic.
func VerifyEnv() []string {
	return setEnv(os.Environ(), "PYTHONDONTWRITEBYTECODE", "1")
}

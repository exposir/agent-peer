// [INPUT]: 依赖标准库 context、encoding/json、fmt、os、os/exec、path/filepath、strings、time 与 pkg/peercore/procgroup
// [OUTPUT]: 导出 EvalOpts、EvalResult、IsVerifyOptOut、HasVerifiableCodeChanges、DetectDefaultVerifyCmd、ListChangedFiles 与 EvaluateTurn
// [POS]: pkg/peercore/safety 的客观验收与零配置默认门禁探测层，衔接硬外墙检查与进程组隔离验收命令执行
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package safety

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/exposir/agent-peer/pkg/peercore/procgroup"
)

// EvalOpts configures a post-turn safety and deterministic verification pass.
type EvalOpts struct {
	WorkDir        string
	BaseSHA        string
	Readonly       bool
	VerifyCmd      string
	AutoVerify     bool
	ProtectedSnap  *RefSnapshot
	ExtraProtected []string
	HomeDir        string
	StripSecrets   bool
	Timeout        time.Duration
}

// EvalResult reports outer-wall violations and deterministic verification outcomes.
type EvalResult struct {
	Passed             bool
	Output             string
	EffectiveCmd       string
	AutoDetected       bool
	ChangedFiles       []string
	BranchViolations   []string
	PathViolations     []string
	VerifyExitCode     int
}

// IsVerifyOptOut reports whether an explicit verify setting disables auto-verify.
func IsVerifyOptOut(cmd string) bool {
	switch strings.ToLower(strings.TrimSpace(cmd)) {
	case "none", "off", "skip":
		return true
	default:
		return false
	}
}

// IsVerifyAuto reports whether an explicit verify setting requests zero-config repo detection.
func IsVerifyAuto(cmd string) bool {
	return strings.EqualFold(strings.TrimSpace(cmd), "auto")
}

// HasVerifiableCodeChanges reports whether changed contains non-doc/non-asset source files.
func HasVerifiableCodeChanges(changed []string) bool {
	for _, f := range changed {
		clean := strings.TrimSpace(f)
		if clean == "" {
			continue
		}
		base := strings.ToLower(filepath.Base(clean))
		if base == "license" || base == "notice" || base == "state.md" || base == "state.json" || base == "state.txt" {
			continue
		}
		switch strings.ToLower(filepath.Ext(base)) {
		case ".md", ".mdx", ".txt", ".rst", ".adoc",
			".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".ico", ".pdf":
			continue
		default:
			return true
		}
	}
	return false
}

// DetectDefaultVerifyCmd inspects workDir and returns its canonical deterministic test gate.
func DetectDefaultVerifyCmd(workDir string) string {
	if strings.TrimSpace(workDir) == "" {
		return ""
	}
	if st, err := os.Stat(filepath.Join(workDir, "scripts", "gate.sh")); err == nil && !st.IsDir() {
		return "bash ./scripts/gate.sh"
	}
	if mkBytes, err := os.ReadFile(filepath.Join(workDir, "Makefile")); err == nil {
		mk := string(mkBytes)
		if hasMakefileTarget(mk, "gate") {
			return "make gate"
		}
		if hasMakefileTarget(mk, "test") {
			return "make test"
		}
	}
	if st, err := os.Stat(filepath.Join(workDir, "go.mod")); err == nil && !st.IsDir() {
		return "go test ./..."
	}
	if st, err := os.Stat(filepath.Join(workDir, "Cargo.toml")); err == nil && !st.IsDir() {
		return "cargo test"
	}
	if pkgBytes, err := os.ReadFile(filepath.Join(workDir, "package.json")); err == nil {
		var pkg struct {
			Scripts map[string]string `json:"scripts"`
		}
		if json.Unmarshal(pkgBytes, &pkg) == nil {
			testScript := strings.TrimSpace(pkg.Scripts["test"])
			if testScript != "" && !strings.Contains(strings.ToLower(testScript), "no test specified") {
				return "npm test"
			}
		}
	}
	if st, err := os.Stat(filepath.Join(workDir, "pyproject.toml")); err == nil && !st.IsDir() {
		return "pytest"
	}
	if st, err := os.Stat(filepath.Join(workDir, "pytest.ini")); err == nil && !st.IsDir() {
		return "pytest"
	}
	return ""
}

func hasMakefileTarget(content, target string) bool {
	prefix := target + ":"
	for _, line := range strings.Split(content, "\n") {
		if strings.HasPrefix(line, prefix) {
			rest := strings.TrimPrefix(line, prefix)
			if rest == "" || rest[0] != '=' {
				return true
			}
		}
	}
	return false
}

// ListChangedFiles returns committed (since baseSHA) plus uncommitted/untracked files in workDir.
func ListChangedFiles(ctx context.Context, workDir, baseSHA string) ([]string, error) {
	if strings.TrimSpace(workDir) == "" {
		return nil, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	seen := make(map[string]bool)
	var out []string
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" || seen[p] {
			return
		}
		seen[p] = true
		out = append(out, p)
	}

	if sha := strings.TrimSpace(baseSHA); sha != "" {
		var buf bytes.Buffer
		cmd := exec.CommandContext(ctx, "git", "-C", workDir, "diff", "--name-only", sha+"..HEAD")
		cmd.Stdout = &buf
		if err := cmd.Run(); err != nil {
			return nil, fmt.Errorf("git diff %s..HEAD failed: %w", sha, err)
		}
		for _, ln := range strings.Split(buf.String(), "\n") {
			add(ln)
		}
	}

	var stBuf bytes.Buffer
	stCmd := exec.CommandContext(ctx, "git", "-C", workDir, "status", "--porcelain", "-uall")
	stCmd.Stdout = &stBuf
	if err := stCmd.Run(); err != nil {
		return out, err
	}
	for _, ln := range strings.Split(stBuf.String(), "\n") {
		if len(ln) < 4 {
			continue
		}
		pathPart := strings.TrimSpace(ln[3:])
		if idx := strings.Index(pathPart, " -> "); idx >= 0 {
			add(strings.Trim(pathPart[:idx], `"`))
			add(strings.Trim(pathPart[idx+4:], `"`))
		} else {
			add(strings.Trim(pathPart, `"`))
		}
	}
	return out, nil
}

// EvaluateTurn runs protected branch rollback, protected path validation, and optional verify commands.
func EvaluateTurn(ctx context.Context, opts EvalOpts) EvalResult {
	if ctx == nil {
		ctx = context.Background()
	}
	res := EvalResult{Passed: true}

	if branchViol := VerifyAndRestoreProtectedRefs(ctx, opts.ProtectedSnap); len(branchViol) > 0 {
		res.Passed = false
		res.BranchViolations = branchViol
		res.Output = "protected branch violation: " + strings.Join(branchViol, "; ")
		return res
	}

	if !opts.Readonly && strings.TrimSpace(opts.WorkDir) != "" {
		changed, err := ListChangedFiles(ctx, opts.WorkDir, opts.BaseSHA)
		if err != nil {
			res.Passed = false
			res.PathViolations = []string{"<git-inspection-failed>"}
			res.Output = "outer-wall git inspection failed: " + err.Error()
			return res
		}
		res.ChangedFiles = changed
		if pathViol := CheckChangedFiles(changed, opts.ExtraProtected, opts.HomeDir); len(pathViol) > 0 {
			res.Passed = false
			res.PathViolations = pathViol
			res.Output = "protected path violation: modified " + strings.Join(pathViol, ", ")
			return res
		}
	}

	cmdText := strings.TrimSpace(opts.VerifyCmd)
	if IsVerifyOptOut(cmdText) {
		return res
	}
	wantAuto := opts.AutoVerify || IsVerifyAuto(cmdText)
	if IsVerifyAuto(cmdText) {
		cmdText = ""
	}
	if cmdText == "" && wantAuto && !opts.Readonly && HasVerifiableCodeChanges(res.ChangedFiles) {
		if detected := DetectDefaultVerifyCmd(opts.WorkDir); detected != "" {
			cmdText = detected
			res.AutoDetected = true
		}
	}
	if cmdText == "" {
		return res
	}

	res.EffectiveCmd = cmdText
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = 5 * time.Minute
	}
	env := os.Environ()
	if opts.StripSecrets {
		env = StripEnv(env)
	}
	sres, err := procgroup.RunShell(ctx, cmdText, procgroup.ShellOpts{
		ShellBin:  "sh",
		CWD:       opts.WorkDir,
		Env:       env,
		Timeout:   timeout,
		WaitDelay: 500 * time.Millisecond,
	})
	res.VerifyExitCode = sres.ExitCode
	res.Output = strings.TrimSpace(sres.Output)
	if err != nil || sres.ExitCode != 0 {
		res.Passed = false
		exitNote := ""
		if err != nil {
			exitNote = err.Error()
		} else if sres.TimedOut {
			exitNote = "timed out (exit 124)"
		} else {
			exitNote = fmt.Sprintf("exit status %d", sres.ExitCode)
		}
		if res.Output == "" {
			res.Output = exitNote
		} else {
			res.Output += "\n(exit: " + exitNote + ")"
		}
		if res.AutoDetected {
			res.Output = fmt.Sprintf("[auto-verify: %s]\n%s", cmdText, res.Output)
		}
	}
	return res
}

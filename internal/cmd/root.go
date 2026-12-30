// [INPUT]: 依赖 internal/proc、internal/store 与同包全部子命令控制器
// [OUTPUT]: 提供 App 运行时容器、AskOpts、Run/Dispatch 顶层命令分发器、用法横幅及作用域当前话题指针读写辅助
// [POS]: internal/cmd 的 CLI 路由总入口，由 cmd/peer/main.go 直接调用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package cmd

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/exposir/agent-peer/internal/proc"
	"github.com/exposir/agent-peer/internal/store"
)

const usageBanner = `peer：和其他 AI agent（claude / codex / qoder / dst / opencode / pi / agy）在持久会话里讨论。
一个话题绑定一个 agent 的一个会话；同一话题的后续消息一律接着这个会话发，上下文不丢。

用法（消息一律从 stdin 读）：
  peer.sh say   [agent] [--scope S] [--cwd 目录] [--wait] [--model 模型] <<'MSG'  # 接着该作用域下这个 agent 的当前话题；没有就新开
  peer.sh new   [agent] [--scope S] [--cwd 目录] [--model 模型] <<'MSG'  # 新开话题并设为当前话题
                                                           # --wait：上一轮没结束就排队等它结束再发（最多 PEER_WAIT 秒，默认 3600），不退出 3
                                                           # --uses a,b：本轮独占的全局资源（如 phone、deploy），被占就排队；say / fork / ask 都可用
                                                           # --model：本轮手动指定模型，优先于 PEER_*_MODEL 和 ~/.peer/config；say / new / fork / ask / merge 可用
                                                           # 并发上限：作用域里同时跑的轮次（say / new / fork / merge / ask --scope 都算）不超过 PEER_MAX_PARALLEL（默认 32），满了排队
  peer.sh fork  [agent] [--scope S] [--from 话题] [--inherit 话题|分支] [--name 标签] [--cwd 目录] [--worktree [--base 引用]] [--readonly] [--model 模型] <<'MSG'  # 分出并行分支（支持至多 PEER_MAX_DEPTH=3 层嵌套、--inherit 暖继承与 --worktree 自动隔离）
  peer.sh spawn [agent] [--mix 配比] [-n 路数] [--each a,b,c] [--parallel N] [--timeout 秒] [--scope S] [--from 话题] [--cwd 目录] [--model 模型] <<'TASKS'  # 按 @标签 或 --each {{item}} 模板批量并发只读探路（默认 claude:15 + deepseek1214）
  peer.sh discuss [agent] [-n 路数] [--rounds 轮数] [--mode team|swarm] [--each a,b,c] [--async] [--parallel N] [--timeout 秒] [--scope S] [--from 话题] [--cwd 目录] [--readonly] [--offline] [--strip-secrets] [--worktree [--base 引用]] [--verify 命令|--auto-verify] [--model 模型] <<'MSG'  # 声明式 DAG 混合沙盒多智能体黑板编排与硬外墙验收
  peer.sh discuss retry-failed|steer <主话题> [--only @a,@b] [--rounds N] [--parallel N] [--timeout 秒]  # 失败分片断点补跑 / 整图续波追问（复用现有会话与 worktree）
  peer.sh peers [主话题] [--scope S] [--json]  # 查看协作队伍实时花名册、状态、认领任务与 worktree 坐标
  peer.sh verify <话题|分支> [--cmd 命令] [--protect 路径,...] [--review [agent]] [--rubric 细则|@文件] [--model 模型] [--fix 轮数] [--scope S]  # 确定性命令+防篡改保护+独立只读复核验证（可选失败自动打回原持久化会话修复）
  peer.sh post  [--topic 话题|分支] [--scope S] [--from 来源] [--kind 类型] [--reply-to N] [--task N] <<'MSG'  # 往共享看板（SQLite WAL + board.jsonl）发帖并分配 #seq
  peer.sh read  [话题|分支] [--scope S] [--seq N] [--since N] [--tail N] [--kind 类型] [--task N] [--compact] [--max-chars C] [--json]  # 增量或按过滤条件读取共享看板
  peer.sh task  <add|claim|done|prove|refute|reopen|split|list|show> ...  # 共享黑板原子任务池（支持 --after ID[,ID] DAG 前置依赖、树形拆分与高并发无冲突认领）
  peer.sh merge [<分支...>|--unmerged] [--from 话题] [--scope S] [--model 模型] [--check|--land|--cleanup] [--digest] [--no-ask] [<<'MSG' 核对意见或汇总]  # 自底向上多级分支合并、worktree 冲突预检/合入清理或摘要归档
  peer.sh drop  <分支...> [--force]                         # 关闭废弃分支并安全清理托管 worktree（保留 transcript 与 state.json）
  peer.sh wait  [话题...] [--scope S|--project [目录]] [--any|--all] [--timeout 秒]  # 等待并行轮次完成并输出状态摘要与回告
                                                           # 省略 agent：优先 PEER_DEFAULT_AGENT / ~/.peer/config default_agent，否则按 claude → codex → qoder → dst → opencode → pi → agy 取第一个装了的
  peer.sh current [--scope S]                             # 该作用域下各 agent 的当前话题
  peer.sh status  [--scope S | --project [目录] [--json] [--verbose]]  # 查看作用域话题，或按 git 项目跨宿主聚合全部持久化话题
  peer.sh attach <话题> [--scope S]                        # 把已有话题设为该作用域下其 agent 的当前话题（会话号变了时接回原话题）
  peer.sh ask   <话题> [--agent claude|codex|qoder|opencode|pi|dst|agy] [--scope S] [--cwd 目录] [--wait] [--model 模型] <<'MSG'   # 指定话题名；给 --scope 才受并发上限约束并登记进该作用域
  peer.sh adopt <话题> --agent <agent> --session <会话号> [--cwd 目录]       # 登记已有会话
  peer.sh list
  peer.sh show  [话题|agent] [--scope S] [--tail N]                         # 给 agent 或不给：取该作用域里它/最近 agent 的当前话题
  peer.sh running [--scope S|--project [目录]|--all]                         # 正在进行的轮次：已跑多久、对方起的子进程、最近活动、工作目录改动
  peer.sh home                                                              # 打印数据目录
  peer.sh gc [--yes] [--compress-days N]                                    # 数据层残留：默认只列出，--yes 才删能证明是残留的部分；--compress-days N 将空闲话题超过 N 天未修改的 raw/*.log 原子 gzip 并回收 board.db WAL

省略 --scope：按进程链取最近的宿主（Claude Code / codex / opencode / pi / agy / qoder）的会话号；识别不到用 default，PEER_SCOPE 可指定
退出码：0 成功；1 参数或前置条件错误；2 agent 调用失败；3 同一话题上一轮还没结束；4 额度/限流（输出里带恢复时间原文）；5 超时被中断`

// App holds shared runtime dependencies for all peer CLI subcommands.
type App struct {
	Cfg    *store.Config
	Stdin  io.Reader
	Stdout io.Writer
	Stderr io.Writer
	LM     *store.LockManager
	Ctx    context.Context
}

func (a *App) ctx() context.Context {
	if a != nil && a.Ctx != nil {
		return a.Ctx
	}
	return context.Background()
}

// AskOpts is the structured internal invocation contract for running one topic turn.
type AskOpts struct {
	Ctx        context.Context
	Topic      string
	Tag        string
	Agent      string
	Scope      string
	CWD        string
	Wait       bool
	Uses       string
	Model      string
	Readonly           bool
	Offline            bool
	StripSecrets       bool
	Msg                string
	GoalHint           string
	AppendSystemPrompt string
	Out                io.Writer // defaults to App.Stdout if nil
	Err        io.Writer // defaults to App.Stderr if nil
	KeepLocks  bool      // caller manages LM.ReleaseAll
	TimeoutSec int       // overrides Cfg.TimeoutSec when > 0
}

// NewApp initializes an App backed by the process environment and standard streams.
func NewApp() *App {
	cfg := store.LoadConfig()
	store.StaleReaper = func(lockDir string, stderr io.Writer) {
		proc.ReapStale(lockDir, cfg.RoundsDir(), stderr)
	}
	return &App{
		Cfg:    cfg,
		Stdin:  os.Stdin,
		Stdout: os.Stdout,
		Stderr: os.Stderr,
		LM:     store.NewLockManager(),
	}
}

// Run is the top-level CLI entrypoint.
func Run(args []string) int {
	if len(args) > 0 && args[0] == "--agent-order" {
		fmt.Println(strings.Join(store.AgentOrder, " "))
		return 0
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP)
	defer stop()
	app := NewApp()
	app.Ctx = ctx
	app.LM.SetContext(ctx)
	defer app.LM.ReleaseAll()
	rc := app.Dispatch(args)
	if ctx.Err() != nil && rc == 0 {
		return 143
	}
	return rc
}

// Dispatch routes subcommands and returns the exact POSIX exit code.
func (a *App) Dispatch(args []string) int {
	if len(args) == 0 {
		fmt.Fprintln(a.Stdout, usageBanner)
		return 1
	}
	sub := args[0]
	rest := args[1:]
	if sub == "--help" || sub == "-h" || sub == "help" {
		fmt.Fprintln(a.Stdout, usageBanner)
		return 0
	}
	for _, arg := range rest {
		if arg == "--help" || arg == "-h" {
			fmt.Fprintln(a.Stdout, usageBanner)
			return 0
		}
	}
	switch sub {
	case "say":
		return a.cmdSayOrNew("say", rest)
	case "new":
		return a.cmdSayOrNew("new", rest)
	case "fork":
		return a.cmdFork(rest)
	case "spawn":
		return a.cmdSpawn(rest)
	case "discuss":
		return a.cmdDiscuss(rest)
	case "peers":
		return a.cmdPeers(rest)
	case "verify":
		return a.cmdVerify(rest)
	case "post":
		return a.cmdPost(rest)
	case "read":
		return a.cmdRead(rest)
	case "task":
		return a.cmdTask(rest)
	case "merge":
		return a.cmdMerge(rest)
	case "drop":
		return a.cmdDrop(rest)
	case "wait":
		return a.cmdWait(rest)
	case "current":
		return a.cmdCurrent(rest)
	case "attach":
		return a.cmdAttach(rest)
	case "status":
		return a.cmdStatus(rest)
	case "ask":
		return a.cmdAsk(rest)
	case "adopt":
		return a.cmdAdopt(rest)
	case "list":
		return a.cmdList()
	case "show":
		return a.cmdShow(rest)
	case "running":
		return a.cmdRunning(rest)
	case "home":
		fmt.Fprintln(a.Stdout, a.Cfg.PeerHome)
		return 0
	case "gc":
		return a.cmdGC(rest)
	default:
		fmt.Fprintln(a.Stdout, usageBanner)
		return 1
	}
}

// Shared helpers used across all command files.

func (a *App) errf(format string, args ...any) {
	fmt.Fprintf(a.Stderr, format+"\n", args...)
}

func (a *App) outf(format string, args ...any) {
	fmt.Fprintf(a.Stdout, format+"\n", args...)
}

func (a *App) readAllStdin() string {
	if a.Stdin == nil {
		return ""
	}
	b, _ := io.ReadAll(a.Stdin)
	return string(b)
}

func (a *App) readStdinIfNotTTY() string {
	if a.Stdin == nil {
		return ""
	}
	if f, ok := a.Stdin.(*os.File); ok {
		if fi, err := f.Stat(); err == nil && (fi.Mode()&os.ModeCharDevice) != 0 {
			return ""
		}
	}
	return a.readAllStdin()
}

func (a *App) topicDir(topic string) string {
	return a.Cfg.TopicDir(topic)
}

func (a *App) currentDir(scope string) string {
	return filepath.Join(a.Cfg.PeerHome, "current", scope)
}

func (a *App) readCurrent(scope, agent string) string {
	return store.ReadTrim(filepath.Join(a.currentDir(scope), agent))
}

func (a *App) readLastAgent(scope string) string {
	return store.ReadTrim(filepath.Join(a.currentDir(scope), ".last"))
}

func (a *App) saveCurrent(scope, agent, topic string) error {
	cd := a.currentDir(scope)
	if err := os.MkdirAll(cd, 0o755); err != nil {
		return err
	}
	if err := store.AtomicWriteFile(filepath.Join(cd, agent), []byte(topic+"\n"), 0o644); err != nil {
		return err
	}
	if err := store.AtomicWriteFile(filepath.Join(cd, ".last"), []byte(agent+"\n"), 0o644); err != nil {
		return err
	}
	return store.AppendUniqueLine(filepath.Join(cd, ".topics"), topic)
}

// resolveRootTopic walks up parent pointers from a topic or branch (or resolves
// from PEER_ROOT_TOPIC / PEER_TOPIC / scope's current topic) to find the root
// topic that owns the shared board.db.
func (a *App) resolveRootTopic(rawTopic, scope string) (string, error) {
	t := strings.TrimSpace(rawTopic)
	if t == "" {
		t = strings.TrimSpace(os.Getenv("PEER_ROOT_TOPIC"))
	}
	if t == "" {
		t = strings.TrimSpace(os.Getenv("PEER_TOPIC"))
	}
	if t == "" {
		if scope == "" {
			scope = store.DefaultScope()
		}
		if err := store.CheckScope(scope); err != nil {
			return "", err
		}
		last := a.readLastAgent(scope)
		if last != "" {
			t = a.readCurrent(scope, last)
		}
		if t == "" {
			for _, ag := range store.AgentOrder {
				if cand := a.readCurrent(scope, ag); cand != "" {
					t = cand
					break
				}
			}
		}
		if t == "" {
			t = a.readCurrent(scope, ".anchor")
		}
	}
	if t == "" {
		return "", fmt.Errorf("未指定话题且当前作用域没有活跃话题，请传 --topic <话题>")
	}
	if err := store.CheckTopic(t); err != nil {
		return "", err
	}
	seen := map[string]bool{}
	for {
		if seen[t] {
			break
		}
		seen[t] = true
		p := store.ReadTrim(filepath.Join(a.topicDir(t), "parent"))
		if p == "" {
			break
		}
		t = p
	}
	return t, nil
}

// isKnownAgent reports whether raw is a valid agent name or alias.
func isKnownAgent(raw string) (string, bool) {
	ag, err := store.NormalizeAgent(raw)
	return ag, err == nil
}

// effectiveReadonly checks flag OR inherited PEER_READONLY env.
func effectiveReadonly(flag bool) bool {
	return flag || os.Getenv("PEER_READONLY") != ""
}

// effectiveOffline checks flag OR inherited PEER_OFFLINE env.
func effectiveOffline(flag bool) bool {
	return flag || os.Getenv("PEER_OFFLINE") != ""
}

// splitLinesNonEmpty splits text into trimmed non-empty lines.
func splitLinesNonEmpty(s string) []string {
	var out []string
	for _, ln := range strings.Split(s, "\n") {
		ln = strings.TrimSpace(ln)
		if ln != "" {
			out = append(out, ln)
		}
	}
	return out
}

// captureOut runs fn with Stdout captured into a buffer.
func captureBuf(fn func(w io.Writer) int) (string, int) {
	var buf bytes.Buffer
	rc := fn(&buf)
	return buf.String(), rc
}

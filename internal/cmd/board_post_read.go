// [INPUT]: 依赖 internal/board 的发帖/读取接口与同包 common.go 的作用域及话题名校验器
// [OUTPUT]: 提供 cmdPost、cmdRead 以及黑板根话题自动解析辅助（bcResolveBoardTopic 等）
// [POS]: internal/cmd 的黑板消息交互命令层，负责 peer post 与 peer read 参数解析和输出
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package cmd

import (
	"encoding/json"
	"errors"
	"fmt"
	"github.com/exposir/agent-peer/internal/board"
	"github.com/exposir/agent-peer/internal/store"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

func bcCheckScope(a *App, scope string) bool { return checkScopeOrErr(a, scope) }
func bcCheckTopic(a *App, topic string) bool { return checkTopicOrErr(a, topic) }
func bcDetectedScope() string                { return detectedHostScope() }
func bcDefaultScope() string                 { return defaultHostScope() }
func bcPeerFrom() string                     { return resolvePeerFrom() }

func bcScopeActiveMainTopic(a *App, scope string) string {
	if scope == "" {
		return ""
	}
	if ag := a.readLastAgent(scope); ag != "" {
		if t := a.readCurrent(scope, ag); t != "" {
			return t
		}
	}
	for _, ag := range store.AgentOrder {
		if t := a.readCurrent(scope, ag); t != "" {
			return t
		}
	}
	if t := a.readCurrent(scope, ".anchor"); t != "" {
		return t
	}
	return ""
}

func bcRootTopicOf(a *App, topic string) string {
	return a.Cfg.RootTopicOf(topic)
}

// bcResolveBoardTopic mirrors peer.sh resolve_board_topic. On invalid topic it prints
// check_topic's error (like the bash subshell die); the caller then prints its own
// "没有当前主话题" error, matching `root="$(resolve_board_topic ...)" || die ...`.
func bcResolveBoardTopic(a *App, topic, scope string) (string, bool) {
	if topic == "" {
		if v := os.Getenv("PEER_ROOT_TOPIC"); v != "" {
			topic = v
		}
	}
	if topic == "" {
		topic = bcScopeActiveMainTopic(a, scope)
	}
	if topic == "" {
		return "", false
	}
	if !bcCheckTopic(a, topic) {
		return "", false
	}
	return bcRootTopicOf(a, topic), true
}

func bcMetaGet(dir, key string) string { return readKVFirstValue(filepath.Join(dir, "meta"), key) }

func bcTopicArg(a *App, root string) string {
	if v := os.Getenv("PEER_TOPIC"); v != "" {
		return v
	}
	return root
}

func bcBoardErr(a *App, err error) int {
	fmt.Fprintf(a.Stderr, "board: %s\n", err.Error())
	if errors.Is(err, board.ErrVerifyFailed) {
		return 2
	}
	if errors.Is(err, board.ErrConflict) {
		return 10
	}
	return 1
}

func bcEncodeJSON(a *App, v any) int {
	enc := json.NewEncoder(a.Stdout)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		a.errf("peer: %v", err)
		return 1
	}
	return 0
}

func (a *App) cmdPost(args []string) int {
	topic := ""
	scope := bcDefaultScope()
	fromLbl := ""
	kind := "post"
	replyTo := ""
	taskID := ""
	for i := 0; i < len(args); {
		f := args[i]
		switch f {
		case "--topic", "--scope", "--from", "--kind", "--reply-to", "--task":
			if i+1 >= len(args) {
				a.errf("peer: %s 需要参数", f)
				return 1
			}
			v := args[i+1]
			i += 2
			switch f {
			case "--topic":
				topic = v
			case "--scope":
				scope = v
			case "--from":
				fromLbl = v
			case "--kind":
				kind = v
			case "--reply-to":
				replyTo = v
			case "--task":
				taskID = v
			}
		default:
			a.errf("peer: 未知参数：%s", f)
			return 1
		}
	}
	if !bcCheckScope(a, scope) {
		return 1
	}
	if replyTo != "" && !cmdDigitsOnly.MatchString(replyTo) {
		a.errf("peer: --reply-to 必须是正整数：%s", replyTo)
		return 1
	}
	if taskID != "" && !cmdDigitsOnly.MatchString(taskID) {
		a.errf("peer: --task 必须是正整数：%s", taskID)
		return 1
	}
	msg := strings.TrimRight(a.readAllStdin(), "\n")
	if strings.TrimSpace(msg) == "" {
		a.errf("peer: 消息为空（从 stdin 传入，例如 heredoc）")
		return 1
	}
	root, ok := bcResolveBoardTopic(a, topic, scope)
	if !ok {
		a.errf("peer: 作用域 %s 没有当前主话题（请用 --topic 指定）", scope)
		return 1
	}
	effTopic := topic
	if effTopic == "" {
		effTopic = bcTopicArg(a, root)
	}
	if st, err := os.Stat(a.topicDir(root)); err != nil || !st.IsDir() {
		a.errf("peer: 话题不存在：%s", root)
		return 1
	}
	if fromLbl == "" {
		if v := os.Getenv("PEER_TOPIC"); v != "" {
			fromLbl = v
		} else {
			fromLbl = bcPeerFrom()
		}
	}
	var rp, tp *int
	if replyTo != "" {
		n, err := strconv.Atoi(replyTo)
		if err != nil {
			a.errf("peer: --reply-to 必须是正整数：%s", replyTo)
			return 1
		}
		rp = &n
	}
	if taskID != "" {
		n, err := strconv.Atoi(taskID)
		if err != nil {
			a.errf("peer: --task 必须是正整数：%s", taskID)
			return 1
		}
		tp = &n
	}
	p, err := board.AppendPost(a.topicDir(root), fromLbl, effTopic, kind, msg, rp, tp)
	if err != nil {
		a.errf("peer: 写入看板失败：%s", root)
		return 1
	}
	a.errf("[peer] #%d 已写入 %s/board.db", p.Seq, root)
	a.outf("#%d", p.Seq)
	return 0
}

func (a *App) cmdRead(args []string) int {
	topic := ""
	scope := bcDefaultScope()
	seqN := ""
	since := "0"
	tailN := ""
	kind := ""
	taskID := ""
	replyTo := ""
	author := ""
	maxChars := ""
	compact := false
	asJSON := false

	i := 0
	if len(args) > 0 && args[0] != "" && !strings.HasPrefix(args[0], "--") {
		topic = args[0]
		i = 1
	}
	for i < len(args) {
		f := args[i]
		switch f {
		case "--scope", "--seq", "--since", "--tail", "--kind", "--task", "--reply-to", "--author", "--max-chars":
			if i+1 >= len(args) {
				a.errf("peer: %s 需要参数", f)
				return 1
			}
			v := args[i+1]
			i += 2
			switch f {
			case "--scope":
				scope = v
			case "--seq":
				seqN = v
			case "--since":
				since = v
			case "--tail":
				tailN = v
			case "--kind":
				kind = v
			case "--task":
				taskID = v
			case "--reply-to":
				replyTo = v
			case "--author":
				author = v
			case "--max-chars":
				maxChars = v
			}
		case "--compact":
			compact = true
			i++
		case "--json":
			asJSON = true
			i++
		default:
			a.errf("peer: 未知参数：%s", f)
			return 1
		}
	}
	if !bcCheckScope(a, scope) {
		return 1
	}
	if seqN != "" && !cmdDigitsOnly.MatchString(seqN) {
		a.errf("peer: --seq 必须是正整数：%s", seqN)
		return 1
	}
	if !cmdDigitsOnly.MatchString(since) {
		a.errf("peer: --since 必须是非负整数：%s", since)
		return 1
	}
	if tailN != "" && !cmdDigitsOnly.MatchString(tailN) {
		a.errf("peer: --tail 必须是非负整数：%s", tailN)
		return 1
	}
	if taskID != "" && !cmdDigitsOnly.MatchString(taskID) {
		a.errf("peer: --task 必须是正整数：%s", taskID)
		return 1
	}
	if replyTo != "" && !cmdDigitsOnly.MatchString(replyTo) {
		a.errf("peer: --reply-to 必须是正整数：%s", replyTo)
		return 1
	}
	if maxChars != "" && !cmdDigitsOnly.MatchString(maxChars) {
		a.errf("peer: --max-chars 必须是非负整数：%s", maxChars)
		return 1
	}
	root, ok := bcResolveBoardTopic(a, topic, scope)
	if !ok {
		a.errf("peer: 作用域 %s 没有当前主话题（请指定话题名）", scope)
		return 1
	}
	opts := board.ReadOpts{
		Kind:    kind,
		Author:  author,
		Compact: compact,
	}
	if seqN != "" {
		opts.Seq, _ = strconv.Atoi(seqN)
	}
	if since != "" {
		opts.Since, _ = strconv.Atoi(since)
	}
	if tailN != "" {
		opts.Tail, _ = strconv.Atoi(tailN)
	}
	if taskID != "" {
		opts.TaskID, _ = strconv.Atoi(taskID)
	}
	if replyTo != "" {
		opts.ReplyTo, _ = strconv.Atoi(replyTo)
	}
	if maxChars != "" {
		opts.MaxChars, _ = strconv.Atoi(maxChars)
	}
	res, err := board.Read(a.topicDir(root), opts)
	if err != nil {
		a.errf("%v", err)
		return 1
	}
	if asJSON {
		fmt.Fprint(a.Stdout, board.FormatReadJSON(res, compact))
	} else {
		fmt.Fprint(a.Stdout, board.FormatRead(res, opts))
	}
	return 0
}

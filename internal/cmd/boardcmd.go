package cmd

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/exposir/agent-peer/internal/board"
	"github.com/exposir/agent-peer/internal/store"
)

var (
	bcNameRe   = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
	bcDigitsRe = regexp.MustCompile(`^[0-9]+$`)
)

func bcCheckScope(a *App, scope string) bool {
	if scope == "." || scope == ".." || !bcNameRe.MatchString(scope) {
		a.errf("peer: 作用域只能用字母、数字、点、下划线、连字符（不能是 . 或 ..）：%s", scope)
		return false
	}
	return true
}

func bcCheckTopic(a *App, topic string) bool {
	if topic == "." || topic == ".." || !bcNameRe.MatchString(topic) {
		a.errf("peer: 话题名只能用字母、数字、点、下划线、连字符（不能是 . 或 ..）：%s", topic)
		return false
	}
	return true
}

// bcDetectedScope mirrors peer.sh detected_scope: PEER_SCOPE wins (including empty),
// otherwise host detection, otherwise "" (no host).
func bcDetectedScope() string {
	if v, ok := os.LookupEnv("PEER_SCOPE"); ok {
		return v
	}
	hi := store.DetectHost()
	if hi.Host == "" || hi.SID == "" {
		return ""
	}
	if hi.Host == "claude" {
		return hi.SID
	}
	return hi.Host + "-" + hi.SID
}

func bcDefaultScope() string {
	s := bcDetectedScope()
	if s == "" {
		return "default"
	}
	return s
}

// bcPeerFrom mirrors peer.sh peer_from (PEER_FROM > host name; PEER_SCOPE set skips host detection).
func bcPeerFrom() string {
	if v := os.Getenv("PEER_FROM"); v != "" {
		return v
	}
	if _, set := os.LookupEnv("PEER_SCOPE"); !set {
		if hi := store.DetectHost(); hi.Host != "" {
			return hi.Host
		}
	}
	return "user"
}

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

// bcMetaGet mirrors peer.sh meta_get (first line matching ^key=).
func bcMetaGet(dir, key string) string {
	b, err := os.ReadFile(filepath.Join(dir, "meta"))
	if err != nil {
		return ""
	}
	prefix := key + "="
	for _, line := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(line, prefix) {
			return strings.TrimSuffix(strings.TrimPrefix(line, prefix), "\r")
		}
	}
	return ""
}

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

type bcTaskCounts struct {
	Open    int `json:"open"`
	Claimed int `json:"claimed"`
	Proved  int `json:"proved"`
	Refuted int `json:"refuted"`
	Split   int `json:"split"`
}

type bcTaskListPayload struct {
	Topic  string       `json:"topic"`
	Counts bcTaskCounts `json:"counts"`
	Tasks  []board.Task `json:"tasks"`
}

// bcWriteTaskListJSON mirrors board.py task-list --json (Python dict key order and indent).
func bcWriteTaskListJSON(a *App, topic string, counts map[string]int, tasks []board.Task) int {
	c := bcTaskCounts{
		Open: counts["open"], Claimed: counts["claimed"], Proved: counts["proved"],
		Refuted: counts["refuted"], Split: counts["split"],
	}
	if tasks == nil {
		tb, _ := json.Marshal(topic)
		fmt.Fprintf(a.Stdout, `{"topic": %s, "counts": {"open": %d, "claimed": %d, "proved": %d, "refuted": %d, "split": %d}, "tasks": []}`+"\n",
			string(tb), c.Open, c.Claimed, c.Proved, c.Refuted, c.Split)
		return 0
	}
	return bcEncodeJSON(a, bcTaskListPayload{Topic: topic, Counts: c, Tasks: tasks})
}

func bcStripTaskPrefix(s string) string {
	s = strings.TrimPrefix(s, "T#")
	s = strings.TrimPrefix(s, "#")
	return s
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
	if replyTo != "" && !bcDigitsRe.MatchString(replyTo) {
		a.errf("peer: --reply-to 必须是正整数：%s", replyTo)
		return 1
	}
	if taskID != "" && !bcDigitsRe.MatchString(taskID) {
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
	if seqN != "" && !bcDigitsRe.MatchString(seqN) {
		a.errf("peer: --seq 必须是正整数：%s", seqN)
		return 1
	}
	if !bcDigitsRe.MatchString(since) {
		a.errf("peer: --since 必须是非负整数：%s", since)
		return 1
	}
	if tailN != "" && !bcDigitsRe.MatchString(tailN) {
		a.errf("peer: --tail 必须是非负整数：%s", tailN)
		return 1
	}
	if taskID != "" && !bcDigitsRe.MatchString(taskID) {
		a.errf("peer: --task 必须是正整数：%s", taskID)
		return 1
	}
	if replyTo != "" && !bcDigitsRe.MatchString(replyTo) {
		a.errf("peer: --reply-to 必须是正整数：%s", replyTo)
		return 1
	}
	if maxChars != "" && !bcDigitsRe.MatchString(maxChars) {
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

func (a *App) cmdTask(args []string) int {
	action := ""
	if len(args) > 0 {
		action = args[0]
		args = args[1:]
	}
	if action == "" {
		a.errf("peer: task 需要子动作：add | claim | done | prove | refute | reopen | split | list | show")
		return 1
	}
	topic := ""
	scope := bcDefaultScope()
	owner := ""
	parent := ""
	verifyCmd := ""
	statusF := ""
	asJSON := false
	tid := ""
	title := ""
	var subs []string

	switch action {
	case "add":
		vcwd := ""
		afterRaw := ""
		for i := 0; i < len(args); {
			f := args[i]
			switch f {
			case "--topic", "--scope", "--from", "--author", "--parent", "--after", "--depends-on", "--verify-cmd", "--verify-cwd", "--cwd", "--title":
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
				case "--from", "--author":
					owner = v
				case "--parent":
					parent = v
				case "--after", "--depends-on":
					if afterRaw != "" {
						afterRaw += "," + v
					} else {
						afterRaw = v
					}
				case "--verify-cmd":
					verifyCmd = v
				case "--verify-cwd", "--cwd":
					vcwd = v
				case "--title":
					title = v
				}
			default:
				if strings.HasPrefix(f, "--") {
					a.errf("peer: 未知参数：%s", f)
					return 1
				}
				if title == "" {
					title = f
					i++
				} else {
					a.errf("peer: 多余参数：%s", f)
					return 1
				}
			}
		}
		if title == "" {
			a.errf("peer: task add 需要任务标题")
			return 1
		}
		if parent != "" && !bcDigitsRe.MatchString(parent) {
			a.errf("peer: --parent 必须是正整数：%s", parent)
			return 1
		}
		if !bcCheckScope(a, scope) {
			return 1
		}
		root, ok := bcResolveBoardTopic(a, topic, scope)
		if !ok {
			a.errf("peer: 作用域 %s 没有当前主话题（请用 --topic 指定）", scope)
			return 1
		}
		if st, err := os.Stat(a.topicDir(root)); err != nil || !st.IsDir() {
			a.errf("peer: 话题不存在：%s", root)
			return 1
		}
		if owner == "" {
			owner = bcTopicArg(a, root)
			if owner == root {
				// ${PEER_TOPIC:-$(peer_from)}
				if os.Getenv("PEER_TOPIC") == "" {
					owner = bcPeerFrom()
				}
			}
		}
		if verifyCmd != "" && vcwd == "" {
			vcwd = bcMetaGet(a.topicDir(root), "cwd")
			if vcwd == "" {
				vcwd, _ = os.Getwd()
			}
		}
		var parentPtr *int
		if parent != "" {
			n, _ := strconv.Atoi(parent)
			parentPtr = &n
		}
		var dependsOn []int
		if strings.TrimSpace(afterRaw) != "" {
			for _, part := range strings.Split(afterRaw, ",") {
				p := strings.TrimSpace(part)
				p = strings.TrimPrefix(p, "T#")
				p = strings.TrimPrefix(p, "#")
				if p == "" {
					continue
				}
				if !bcDigitsRe.MatchString(p) {
					a.errf("peer: --after 必须是正整数任务编号（逗号分隔）：%s", part)
					return 1
				}
				n, _ := strconv.Atoi(p)
				if n <= 0 {
					a.errf("peer: --after 必须是正整数任务编号：%s", part)
					return 1
				}
				dependsOn = append(dependsOn, n)
			}
		}
		body := strings.Trim(a.readStdinIfNotTTY(), "\n")
		newID, err := board.TaskAddDeps(a.topicDir(root), title, body, parentPtr, dependsOn, verifyCmd, vcwd, owner, bcTopicArg(a, root), false)
		if err != nil {
			return bcBoardErr(a, err)
		}
		a.errf("[peer] 已新增任务 T#%d（%s）", newID, root)
		a.outf("T#%d", newID)
		return 0

	case "claim":
		for i := 0; i < len(args); {
			f := args[i]
			switch f {
			case "--topic", "--scope", "--owner", "--from":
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
				case "--owner", "--from":
					owner = v
				}
			case "--json":
				asJSON = true
				i++
			default:
				if strings.HasPrefix(f, "--") {
					a.errf("peer: 未知参数：%s", f)
					return 1
				}
				if tid == "" {
					tid = bcStripTaskPrefix(f)
					i++
				} else {
					a.errf("peer: 多余参数：%s", f)
					return 1
				}
			}
		}
		if tid != "" && !bcDigitsRe.MatchString(tid) {
			a.errf("peer: 任务 ID 必须是正整数：%s", tid)
			return 1
		}
		if !bcCheckScope(a, scope) {
			return 1
		}
		root, ok := bcResolveBoardTopic(a, topic, scope)
		if !ok {
			a.errf("peer: 作用域 %s 没有当前主话题（请用 --topic 指定）", scope)
			return 1
		}
		if st, err := os.Stat(a.topicDir(root)); err != nil || !st.IsDir() {
			a.errf("peer: 话题不存在：%s", root)
			return 1
		}
		if owner == "" {
			if v := os.Getenv("PEER_TOPIC"); v != "" {
				owner = v
			} else {
				owner = bcPeerFrom()
			}
		}
		var taskIDPtr *int
		if tid != "" {
			n, _ := strconv.Atoi(tid)
			taskIDPtr = &n
		}
		task, err := board.TaskClaim(a.topicDir(root), owner, bcTopicArg(a, root), taskIDPtr)
		if err != nil {
			return bcBoardErr(a, err)
		}
		if asJSON {
			return bcEncodeJSON(a, task)
		}
		a.outf("CLAIMED T#%d (%s)", task.ID, task.Title)
		if task.Body != "" {
			a.outf("%s", task.Body)
		}
		return 0

	case "done", "prove", "refute", "reopen":
		mapped := "proved"
		if action == "refute" {
			mapped = "refuted"
		}
		if action == "reopen" {
			mapped = "open"
		}
		vcwd := ""
		for i := 0; i < len(args); {
			f := args[i]
			switch f {
			case "--topic", "--scope", "--owner", "--from", "--cwd":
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
				case "--owner", "--from":
					owner = v
				case "--cwd":
					vcwd = v
				}
			default:
				if strings.HasPrefix(f, "--") {
					a.errf("peer: 未知参数：%s", f)
					return 1
				}
				if tid == "" {
					tid = bcStripTaskPrefix(f)
					i++
				} else {
					a.errf("peer: 多余参数：%s", f)
					return 1
				}
			}
		}
		if tid == "" || !bcDigitsRe.MatchString(tid) {
			a.errf("peer: task %s 需要正整数任务 ID", action)
			return 1
		}
		if !bcCheckScope(a, scope) {
			return 1
		}
		root, ok := bcResolveBoardTopic(a, topic, scope)
		if !ok {
			a.errf("peer: 作用域 %s 没有当前主话题（请用 --topic 指定）", scope)
			return 1
		}
		if st, err := os.Stat(a.topicDir(root)); err != nil || !st.IsDir() {
			a.errf("peer: 话题不存在：%s", root)
			return 1
		}
		if owner == "" {
			if v := os.Getenv("PEER_TOPIC"); v != "" {
				owner = v
			} else {
				owner = bcPeerFrom()
			}
		}
		if vcwd == "" {
			vcwd, _ = os.Getwd()
		}
		id, _ := strconv.Atoi(tid)
		result := strings.Trim(a.readStdinIfNotTTY(), "\n")
		task, err := board.TaskUpdate(a.topicDir(root), id, mapped, owner, result, bcTopicArg(a, root), vcwd)
		if err != nil {
			return bcBoardErr(a, err)
		}
		a.outf("T#%d -> %s", task.ID, mapped)
		return 0

	case "split":
		for i := 0; i < len(args); {
			f := args[i]
			switch f {
			case "--topic", "--scope", "--from", "--author", "--owner", "--sub":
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
				case "--from", "--author", "--owner":
					owner = v
				case "--sub":
					subs = append(subs, v)
				}
			default:
				if strings.HasPrefix(f, "--") {
					a.errf("peer: 未知参数：%s", f)
					return 1
				}
				if tid == "" {
					tid = bcStripTaskPrefix(f)
					i++
				} else {
					a.errf("peer: 多余参数：%s", f)
					return 1
				}
			}
		}
		if tid == "" || !bcDigitsRe.MatchString(tid) {
			a.errf("peer: task split 需要正整数父任务 ID")
			return 1
		}
		if !bcCheckScope(a, scope) {
			return 1
		}
		root, ok := bcResolveBoardTopic(a, topic, scope)
		if !ok {
			a.errf("peer: 作用域 %s 没有当前主话题（请用 --topic 指定）", scope)
			return 1
		}
		if st, err := os.Stat(a.topicDir(root)); err != nil || !st.IsDir() {
			a.errf("peer: 话题不存在：%s", root)
			return 1
		}
		if owner == "" {
			if v := os.Getenv("PEER_TOPIC"); v != "" {
				owner = v
			} else {
				owner = bcPeerFrom()
			}
		}
		stdin := ""
		if len(subs) == 0 {
			stdin = a.readStdinIfNotTTY()
		}
		items, err := board.ParseSplitInput(subs, stdin)
		if err != nil {
			a.errf("board: %v", err)
			return 1
		}
		parentID, _ := strconv.Atoi(tid)
		created, err := board.TaskSplit(a.topicDir(root), parentID, items, owner, bcTopicArg(a, root))
		if err != nil {
			return bcBoardErr(a, err)
		}
		parts := make([]string, 0, len(created))
		for _, cid := range created {
			parts = append(parts, strconv.Itoa(cid))
		}
		a.outf("%s", strings.Join(parts, " "))
		return 0

	case "list":
		for i := 0; i < len(args); {
			f := args[i]
			switch f {
			case "--topic", "--scope", "--status", "--parent", "--owner":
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
				case "--status":
					statusF = v
				case "--parent":
					parent = v
				case "--owner":
					owner = v
				}
			case "--json":
				asJSON = true
				i++
			default:
				if strings.HasPrefix(f, "--") {
					a.errf("peer: 未知参数：%s", f)
					return 1
				}
				if topic == "" {
					topic = f
					i++
				} else {
					a.errf("peer: 多余参数：%s", f)
					return 1
				}
			}
		}
		if parent != "" && !bcDigitsRe.MatchString(parent) {
			a.errf("peer: --parent 必须是正整数：%s", parent)
			return 1
		}
		if !bcCheckScope(a, scope) {
			return 1
		}
		root, ok := bcResolveBoardTopic(a, topic, scope)
		if !ok {
			a.errf("peer: 作用域 %s 没有当前主话题（请指定话题名）", scope)
			return 1
		}
		var parentPtr *int
		if parent != "" {
			n, _ := strconv.Atoi(parent)
			parentPtr = &n
		}
		counts, tasks, err := board.TaskList(a.topicDir(root), statusF, parentPtr, owner)
		if err != nil {
			return bcBoardErr(a, err)
		}
		if asJSON {
			if rc := bcWriteTaskListJSON(a, root, counts, tasks); rc != 0 {
				return rc
			}
		} else {
			fmt.Fprint(a.Stdout, board.FormatTaskList(root, counts, tasks))
		}
		return 0

	case "show":
		for i := 0; i < len(args); {
			f := args[i]
			switch f {
			case "--topic", "--scope":
				if i+1 >= len(args) {
					a.errf("peer: %s 需要参数", f)
					return 1
				}
				v := args[i+1]
				i += 2
				if f == "--topic" {
					topic = v
				} else {
					scope = v
				}
			case "--json":
				asJSON = true
				i++
			default:
				if strings.HasPrefix(f, "--") {
					a.errf("peer: 未知参数：%s", f)
					return 1
				}
				if tid == "" {
					tid = bcStripTaskPrefix(f)
					i++
				} else {
					a.errf("peer: 多余参数：%s", f)
					return 1
				}
			}
		}
		if tid == "" || !bcDigitsRe.MatchString(tid) {
			a.errf("peer: task show 需要正整数任务 ID")
			return 1
		}
		if !bcCheckScope(a, scope) {
			return 1
		}
		root, ok := bcResolveBoardTopic(a, topic, scope)
		if !ok {
			a.errf("peer: 作用域 %s 没有当前主话题（请用 --topic 指定）", scope)
			return 1
		}
		id, _ := strconv.Atoi(tid)
		task, children, posts, err := board.TaskShow(a.topicDir(root), id)
		if err != nil {
			return bcBoardErr(a, err)
		}
		if asJSON {
			fmt.Fprint(a.Stdout, board.FormatTaskShowJSON(task, children, posts))
		} else {
			fmt.Fprint(a.Stdout, board.FormatTaskShow(task, children, posts))
		}
		return 0

	default:
		a.errf("peer: 未知 task 动作：%s（支持 add|claim|done|prove|refute|reopen|split|list|show）", action)
		return 1
	}
}

// [INPUT]: 依赖同包 openBoard/openBoardReadOnly、withTx、queryTasks、getTask、insertPost、mirrorTasksJSON、nextUpdatedAt 与 pyMarshal
// [OUTPUT]: 提供 ParseSplitInput、TaskSplit（写入单调 RFC3339Nano updated_at）、只读 TaskList/TaskShow（无 board.db 不建库）及其文本/JSON 格式化输出器
// [POS]: internal/board 的任务拆解与只读视图投影层，支撑 peer task split/list/show
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package board

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

// ParseSplitInput mirrors board.py parse_split_items.
func ParseSplitInput(subs []string, stdin string) ([]SplitItem, error) {
	items := make([]SplitItem, 0)
	for _, raw := range subs {
		if idx := strings.Index(raw, "|"); idx >= 0 {
			items = append(items, SplitItem{Title: strings.TrimSpace(raw[:idx]), Body: strings.TrimSpace(raw[idx+1:])})
		} else {
			items = append(items, SplitItem{Title: strings.TrimSpace(raw), Body: ""})
		}
	}
	if len(items) == 0 {
		raw := strings.TrimSpace(stdin)
		if strings.HasPrefix(raw, "[") {
			dec := json.NewDecoder(strings.NewReader(raw))
			dec.UseNumber()
			var arr []any
			if err := dec.Decode(&arr); err != nil {
				return nil, err
			}
			for _, obj := range arr {
				switch x := obj.(type) {
				case map[string]any:
					if tv, ok := x["title"]; ok && pyTruthy(tv) {
						title := strings.TrimSpace(pyStr(tv))
						body := ""
						if bv, ok := x["body"]; ok && pyTruthy(bv) {
							body = strings.TrimSpace(pyStr(bv))
						}
						items = append(items, SplitItem{Title: title, Body: body})
					}
				case string:
					if strings.TrimSpace(x) != "" {
						items = append(items, SplitItem{Title: strings.TrimSpace(x), Body: ""})
					}
				}
			}
		} else {
			var curT *string
			var curB []string
			flush := func() {
				if curT != nil {
					items = append(items, SplitItem{Title: *curT, Body: strings.TrimSpace(strings.Join(curB, "\n"))})
				}
			}
			for _, line := range splitLinesPy(raw) {
				if strings.HasPrefix(line, "@") {
					flush()
					t := strings.TrimSpace(line[1:])
					curT = &t
					curB = nil
				} else if curT != nil {
					curB = append(curB, line)
				} else if strings.TrimSpace(line) != "" {
					items = append(items, SplitItem{Title: strings.TrimSpace(line), Body: ""})
				}
			}
			flush()
		}
	}
	out := make([]SplitItem, 0, len(items))
	for _, it := range items {
		if it.Title != "" {
			out = append(out, it)
		}
	}
	return out, nil
}

// TaskSplit mirrors board.py task-split.
func TaskSplit(rootDir string, parentID int, items []SplitItem, author, topic string) ([]int, error) {
	if len(items) == 0 {
		return nil, errf("task split 需要至少一个子任务（--sub '标题|说明' 或 stdin）")
	}
	if author == "" {
		author = "coordinator"
	}
	if topic == "" {
		topic = topicName(rootDir)
	}
	h, err := openBoard(rootDir)
	if err != nil {
		return nil, err
	}
	defer h.Close()
	createdAt := nowISO()
	updatedAt := nextUpdatedAt()
	type splitRes struct {
		parent  Task
		created []int
	}
	sr, err := withTx(h, func(c *sql.Conn) (splitRes, error) {
		ctx := context.Background()
		parent, err := getTask(ctx, c, parentID)
		if err == sql.ErrNoRows {
			return splitRes{}, errf("父任务 #%d 不存在", parentID)
		}
		if err != nil {
			return splitRes{}, err
		}
		if _, err := c.ExecContext(ctx, "UPDATE tasks SET status='split', updated_at=? WHERE id=?", updatedAt, parentID); err != nil {
			return splitRes{}, err
		}
		created := make([]int, 0, len(items))
		for _, it := range items {
			res, err := c.ExecContext(ctx, "INSERT INTO tasks(parent_id, title, body, status, owner, result, verify_cmd, created_at, updated_at) VALUES(?,?,?,'open','','','',?,?)", parentID, it.Title, it.Body, createdAt, updatedAt)
			if err != nil {
				return splitRes{}, err
			}
			id, err := res.LastInsertId()
			if err != nil {
				return splitRes{}, err
			}
			created = append(created, int(id))
		}
		return splitRes{parent: parent, created: created}, nil
	})
	if err != nil {
		return nil, err
	}
	var sb strings.Builder
	for i, cid := range sr.created {
		if i > 0 {
			sb.WriteByte('\n')
		}
		sb.WriteString(fmt.Sprintf("- T#%d: %s", cid, items[i].Title))
	}
	body := fmt.Sprintf("拆分任务 T#%d（%s）为 %d 个子任务：\n%s", sr.parent.ID, sr.parent.Title, len(sr.created), sb.String())
	if _, err := insertPost(h, author, topic, "split", body, nil, &sr.parent.ID); err != nil {
		return nil, err
	}
	if err := mirrorTasksJSON(h); err != nil {
		return nil, err
	}
	return sr.created, nil
}

// TaskList mirrors board.py task-list. A nil tasks slice signals a missing board.db.
func TaskList(rootDir, statusFilter string, parentID *int, owner string) (map[string]int, []Task, error) {
	h, err := openBoardReadOnly(rootDir)
	if errors.Is(err, errNoBoardDB) {
		return zeroStatusCounts(), nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	defer h.Close()
	ctx := context.Background()
	var where []string
	var params []any
	if statusFilter != "" {
		var sts []string
		for _, s := range strings.Split(statusFilter, ",") {
			s = strings.TrimSpace(s)
			if s != "" {
				sts = append(sts, s)
			}
		}
		ph := make([]string, len(sts))
		for i := range sts {
			ph[i] = "?"
			params = append(params, sts[i])
		}
		where = append(where, "status IN ("+strings.Join(ph, ",")+")")
	}
	if parentID != nil {
		where = append(where, "parent_id = ?")
		params = append(params, *parentID)
	}
	if owner != "" {
		where = append(where, "owner = ?")
		params = append(params, owner)
	}
	cols := taskSelectCols(ctx, h.conn)
	sqlStr := "SELECT " + cols + " FROM tasks"
	if len(where) > 0 {
		sqlStr += " WHERE " + strings.Join(where, " AND ")
	}
	sqlStr += " ORDER BY id ASC"
	tasks, err := queryTasks(ctx, h.conn, sqlStr, params...)
	if err != nil {
		return nil, nil, err
	}
	counts := zeroStatusCounts()
	rows, err := h.conn.QueryContext(ctx, "SELECT status, COUNT(*) AS n FROM tasks GROUP BY status")
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var st string
		var n int
		if err := rows.Scan(&st, &n); err != nil {
			return nil, nil, err
		}
		if _, ok := counts[st]; ok {
			counts[st] = n
		}
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	return counts, tasks, nil
}

func countOf(counts map[string]int, k string) int {
	if counts == nil {
		return 0
	}
	return counts[k]
}

// FormatTaskList renders board.py task-list text output (including trailing newline).
func FormatTaskList(topic string, counts map[string]int, tasks []Task) string {
	if tasks == nil {
		return fmt.Sprintf("（话题 %s 暂无任务）\n", topic)
	}
	if len(tasks) == 0 {
		return fmt.Sprintf("（任务池无匹配项；总计 open=%d claimed=%d proved=%d refuted=%d split=%d）\n",
			countOf(counts, "open"), countOf(counts, "claimed"), countOf(counts, "proved"), countOf(counts, "refuted"), countOf(counts, "split"))
	}
	var sb strings.Builder
	sb.WriteString(fmt.Sprintf("# 任务池 %s（open=%d claimed=%d proved=%d refuted=%d split=%d）\n",
		topic, countOf(counts, "open"), countOf(counts, "claimed"), countOf(counts, "proved"), countOf(counts, "refuted"), countOf(counts, "split")))
	for _, t := range tasks {
		parentS := ""
		if t.ParentID != nil {
			parentS = fmt.Sprintf(" <- T#%d", *t.ParentID)
		}
		afterS := ""
		if len(t.DependsOn) > 0 {
			afterS = " after=" + formatDepRefs(t.DependsOn)
		}
		assigneeS := ""
		if t.Assignee != "" {
			assigneeS = " ->@" + t.Assignee
		}
		ownerS := ""
		if t.Owner != "" {
			ownerS = " @" + t.Owner
		}
		resS := ""
		if t.Result != "" {
			resS = " | " + compactText(t.Result, 140)
		}
		sb.WriteString(fmt.Sprintf("- T#%d [%s]%s%s%s%s: %s%s\n", t.ID, t.Status, assigneeS, ownerS, parentS, afterS, t.Title, resS))
	}
	return sb.String()
}

// FormatTaskListJSON renders board.py task-list --json output.
func FormatTaskListJSON(topic string, counts map[string]int, tasks []Task) string {
	type payload struct {
		Topic  string         `json:"topic"`
		Counts map[string]int `json:"counts"`
		Tasks  []Task         `json:"tasks"`
	}
	if counts == nil {
		counts = zeroStatusCounts()
	}
	// Ensure all five keys exist.
	full := zeroStatusCounts()
	for k, v := range counts {
		full[k] = v
	}
	if tasks == nil {
		tasks = []Task{}
	}
	// Build counts with fixed key order via a tiny struct-like wrapper.
	ordered := make(map[string]int, 0)
	_ = ordered
	var sb strings.Builder
	// Manually assemble in Python order: open, claimed, proved, refuted, split.
	countsJSON := fmt.Sprintf(`{"open": %d, "claimed": %d, "proved": %d, "refuted": %d, "split": %d}`,
		full["open"], full["claimed"], full["proved"], full["refuted"], full["split"])
	tasksJSON := strings.TrimSpace(pyMarshal(tasks, 2))
	// Align nested indentation of tasks with indent=2 payload.
	tasksIndented := indentBlock(tasksJSON, 2)
	if len(tasks) == 0 {
		tasksIndented = "[]"
	}
	sb.WriteString("{\n")
	sb.WriteString(fmt.Sprintf("  \"topic\": %s,\n", pyQuote(topic)))
	sb.WriteString(fmt.Sprintf("  \"counts\": %s,\n", countsJSON))
	sb.WriteString(fmt.Sprintf("  \"tasks\": %s\n", tasksIndented))
	sb.WriteString("}\n")
	return sb.String()
}

func indentBlock(s string, spaces int) string {
	if s == "" {
		return s
	}
	pad := strings.Repeat(" ", spaces)
	lines := strings.Split(s, "\n")
	for i := 1; i < len(lines); i++ {
		if lines[i] != "" {
			lines[i] = pad + lines[i]
		}
	}
	return strings.Join(lines, "\n")
}

// TaskShow mirrors board.py task-show.
func TaskShow(rootDir string, taskID int) (Task, []Task, []Post, error) {
	h, err := openBoardReadOnly(rootDir)
	if errors.Is(err, errNoBoardDB) {
		return Task{}, nil, nil, errf("任务 #%d 不存在", taskID)
	}
	if err != nil {
		return Task{}, nil, nil, err
	}
	defer h.Close()
	ctx := context.Background()
	t, err := getTaskRO(ctx, h.conn, taskID)
	if err == sql.ErrNoRows {
		return Task{}, nil, nil, errf("任务 #%d 不存在", taskID)
	}
	if err != nil {
		return Task{}, nil, nil, err
	}
	children := make([]Task, 0)
	rows, err := h.conn.QueryContext(ctx, "SELECT id, title, status, owner FROM tasks WHERE parent_id=? ORDER BY id ASC", taskID)
	if err != nil {
		return Task{}, nil, nil, err
	}
	for rows.Next() {
		var c Task
		if err := rows.Scan(&c.ID, &c.Title, &c.Status, &c.Owner); err != nil {
			rows.Close()
			return Task{}, nil, nil, err
		}
		children = append(children, c)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return Task{}, nil, nil, err
	}
	rows.Close()
	posts := make([]Post, 0)
	prows, err := h.conn.QueryContext(ctx, "SELECT seq, time, author, kind, body FROM posts WHERE task_id=? ORDER BY seq ASC", taskID)
	if err != nil {
		return Task{}, nil, nil, err
	}
	for prows.Next() {
		var p Post
		if err := prows.Scan(&p.Seq, &p.Time, &p.Author, &p.Kind, &p.Body); err != nil {
			prows.Close()
			return Task{}, nil, nil, err
		}
		posts = append(posts, p)
	}
	if err := prows.Err(); err != nil {
		prows.Close()
		return Task{}, nil, nil, err
	}
	prows.Close()
	return t, children, posts, nil
}

// FormatTaskShow renders board.py task-show text output (including trailing newline).
func FormatTaskShow(t Task, children []Task, posts []Post) string {
	lines := []string{fmt.Sprintf("# T#%d [%s] %s", t.ID, t.Status, t.Title)}
	if t.ParentID != nil {
		lines = append(lines, fmt.Sprintf("parent: T#%d", *t.ParentID))
	}
	if t.Assignee != "" {
		lines = append(lines, "assignee: @"+t.Assignee)
	}
	if t.Owner != "" {
		lines = append(lines, "owner: "+t.Owner)
	}
	if t.Body != "" {
		lines = append(lines, "", t.Body)
	}
	if t.Result != "" {
		lines = append(lines, "", "## 结果", t.Result)
	}
	if len(children) > 0 {
		lines = append(lines, "", "## 子任务")
		for _, c := range children {
			line := fmt.Sprintf("- T#%d [%s] %s", c.ID, c.Status, c.Title)
			if c.Owner != "" {
				line += " @" + c.Owner
			}
			lines = append(lines, line)
		}
	}
	if len(posts) > 0 {
		lines = append(lines, "", fmt.Sprintf("## 关联板帖（%d 条）", len(posts)))
		for _, p := range posts {
			lines = append(lines, fmt.Sprintf("- #%d (%s) %s: %s", p.Seq, p.Kind, p.Author, compactText(p.Body, 200)))
		}
	}
	return strings.Join(lines, "\n") + "\n"
}

// FormatTaskShowJSON renders board.py task-show --json output.
func FormatTaskShowJSON(t Task, children []Task, posts []Post) string {
	type childJSON struct {
		ID     int    `json:"id"`
		Title  string `json:"title"`
		Status string `json:"status"`
		Owner  string `json:"owner"`
	}
	type postJSON struct {
		Seq    int    `json:"seq"`
		Time   string `json:"time"`
		Author string `json:"author"`
		Kind   string `json:"kind"`
		Body   string `json:"body"`
	}
	type payload struct {
		Task     Task        `json:"task"`
		Children []childJSON `json:"children"`
		Posts    []postJSON  `json:"posts"`
	}
	cs := make([]childJSON, 0, len(children))
	for _, c := range children {
		cs = append(cs, childJSON{ID: c.ID, Title: c.Title, Status: c.Status, Owner: c.Owner})
	}
	ps := make([]postJSON, 0, len(posts))
	for _, p := range posts {
		ps = append(ps, postJSON{Seq: p.Seq, Time: p.Time, Author: p.Author, Kind: p.Kind, Body: p.Body})
	}
	return pyMarshal(payload{Task: t, Children: cs, Posts: ps}, 2) + "\n"
}

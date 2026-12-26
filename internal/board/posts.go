// [INPUT]: 依赖同包 openBoard/openBoardReadOnly、parseLegacyRow、withTx、mirrorJSONL、pyMarshal 与 Post/ReadOpts/Stats 类型
// [OUTPUT]: 提供 AppendPost、只读 Read（无 board.db 时内存解析 board.jsonl）、ReadUnreadReplies、FormatRead、FormatReadJSON 与 GetStats 黑板发帖与检索能力
// [POS]: internal/board 的消息流读写与统计聚合层，支撑 peer post/read 与编排轮次共识检查
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package board

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode/utf8"
)

func insertPost(h *handle, author, topic, kind, body string, replyTo, taskID *int) (Post, error) {
	ts := nowISO()
	p, err := withTx(h, func(c *sql.Conn) (Post, error) {
		ctx := context.Background()
		res, err := c.ExecContext(ctx, "INSERT INTO posts(time, author, topic, kind, reply_to, task_id, body) VALUES(?,?,?,?,?,?,?)", ts, author, topic, kind, nullInt(replyTo), nullInt(taskID), body)
		if err != nil {
			return Post{}, err
		}
		id, err := res.LastInsertId()
		if err != nil {
			return Post{}, err
		}
		return Post{Seq: int(id), Time: ts, Author: author, Topic: topic, Kind: kind, ReplyTo: replyTo, TaskID: taskID, Body: body}, nil
	})
	if err != nil {
		return Post{}, err
	}
	if err := mirrorJSONL(h.root, p); err != nil {
		return Post{}, err
	}
	return p, nil
}

// AppendPost mirrors board.py post.
func AppendPost(rootDir, author, topic, kind, body string, replyTo, taskID *int) (Post, error) {
	body = strings.Trim(body, "\n")
	if strings.TrimSpace(body) == "" {
		return Post{}, errf("消息不能为空")
	}
	if topic == "" {
		topic = topicName(rootDir)
	}
	if kind == "" {
		kind = "post"
	}
	h, err := openBoard(rootDir)
	if err != nil {
		return Post{}, err
	}
	defer h.Close()
	return insertPost(h, author, topic, kind, body, replyTo, taskID)
}

// readLegacyJSONLPosts parses board.jsonl in memory without touching board.db.
func readLegacyJSONLPosts(rootDir string) ([]Post, int) {
	raw, err := os.ReadFile(filepath.Join(rootDir, "board.jsonl"))
	if err != nil {
		return nil, 0
	}
	entries := make([]Post, 0)
	seen := map[int]bool{}
	maxSeq := 0
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		dec := json.NewDecoder(strings.NewReader(line))
		dec.UseNumber()
		var o map[string]any
		if err := dec.Decode(&o); err != nil || o == nil {
			continue
		}
		p, seqInt, ok := parseLegacyRow(o, rootDir, nowISO())
		if !ok {
			continue
		}
		if seqInt > 0 {
			if seen[seqInt] {
				continue
			}
			seen[seqInt] = true
			p.Seq = seqInt
			if seqInt > maxSeq {
				maxSeq = seqInt
			}
		} else {
			maxSeq++
			p.Seq = maxSeq
			seen[maxSeq] = true
		}
		entries = append(entries, p)
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Seq < entries[j].Seq })
	return entries, maxSeq
}

func filterReadPosts(entries []Post, opts ReadOpts) []Post {
	out := make([]Post, 0, len(entries))
	var kinds map[string]bool
	if opts.Seq == 0 && opts.Kind != "" {
		kinds = map[string]bool{}
		for _, k := range strings.Split(opts.Kind, ",") {
			k = strings.TrimSpace(k)
			if k != "" {
				kinds[k] = true
			}
		}
	}
	for _, p := range entries {
		if opts.Seq != 0 {
			if p.Seq != opts.Seq {
				continue
			}
		} else {
			if opts.Since > 0 && p.Seq <= opts.Since {
				continue
			}
			if len(kinds) > 0 && !kinds[p.Kind] {
				continue
			}
			if opts.TaskID != 0 && (p.TaskID == nil || *p.TaskID != opts.TaskID) {
				continue
			}
			if opts.ReplyTo != 0 && (p.ReplyTo == nil || *p.ReplyTo != opts.ReplyTo) {
				continue
			}
			if opts.Author != "" && p.Author != opts.Author {
				continue
			}
		}
		if opts.Compact {
			p.Text = compactText(p.Body, 1200)
		} else {
			p.Text = p.Body
		}
		out = append(out, p)
	}
	return out
}

// Read mirrors board.py read. Existing board.db is opened read-only without
// sidecar or migration writes; without board.db, board.jsonl is parsed in memory.
func Read(rootDir string, opts ReadOpts) (ReadResult, error) {
	topic := topicName(rootDir)
	h, err := openBoardReadOnly(rootDir)
	if errors.Is(err, errNoBoardDB) {
		if !fileExists(filepath.Join(rootDir, "board.jsonl")) {
			return ReadResult{Topic: topic, Head: 0, Entries: nil}, nil
		}
		entries, head := readLegacyJSONLPosts(rootDir)
		entries = filterReadPosts(entries, opts)
		if opts.Tail > 0 && len(entries) > opts.Tail {
			entries = entries[len(entries)-opts.Tail:]
		}
		return ReadResult{Topic: topic, Head: head, Entries: entries}, nil
	}
	if err != nil {
		return ReadResult{}, err
	}
	defer h.Close()
	ctx := context.Background()
	var head int
	if err := h.conn.QueryRowContext(ctx, "SELECT COALESCE(MAX(seq), 0) FROM posts").Scan(&head); err != nil {
		return ReadResult{}, err
	}
	var where []string
	var params []any
	if opts.Seq != 0 {
		where = append(where, "seq = ?")
		params = append(params, opts.Seq)
	} else {
		if opts.Since > 0 {
			where = append(where, "seq > ?")
			params = append(params, opts.Since)
		}
		if opts.Kind != "" {
			var kinds []string
			for _, k := range strings.Split(opts.Kind, ",") {
				k = strings.TrimSpace(k)
				if k != "" {
					kinds = append(kinds, k)
				}
			}
			if len(kinds) > 0 {
				ph := make([]string, len(kinds))
				for i := range kinds {
					ph[i] = "?"
					params = append(params, kinds[i])
				}
				where = append(where, "kind IN ("+strings.Join(ph, ",")+")")
			}
		}
		if opts.TaskID != 0 {
			where = append(where, "task_id = ?")
			params = append(params, opts.TaskID)
		}
		if opts.ReplyTo != 0 {
			where = append(where, "reply_to = ?")
			params = append(params, opts.ReplyTo)
		}
		if opts.Author != "" {
			where = append(where, "author = ?")
			params = append(params, opts.Author)
		}
	}
	sqlStr := "SELECT seq, time, author, topic, kind, reply_to, task_id, body FROM posts"
	if len(where) > 0 {
		sqlStr += " WHERE " + strings.Join(where, " AND ")
	}
	sqlStr += " ORDER BY seq ASC"
	rows, err := h.conn.QueryContext(ctx, sqlStr, params...)
	if err != nil {
		return ReadResult{}, err
	}
	entries := make([]Post, 0)
	for rows.Next() {
		var p Post
		var replyTo, taskID sql.NullInt64
		if err := rows.Scan(&p.Seq, &p.Time, &p.Author, &p.Topic, &p.Kind, &replyTo, &taskID, &p.Body); err != nil {
			rows.Close()
			return ReadResult{}, err
		}
		if replyTo.Valid {
			v := int(replyTo.Int64)
			p.ReplyTo = &v
		}
		if taskID.Valid {
			v := int(taskID.Int64)
			p.TaskID = &v
		}
		if opts.Compact {
			p.Text = compactText(p.Body, 1200)
		} else {
			p.Text = p.Body
		}
		entries = append(entries, p)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return ReadResult{}, err
	}
	rows.Close()
	if opts.Tail > 0 && len(entries) > opts.Tail {
		entries = entries[len(entries)-opts.Tail:]
	}
	return ReadResult{Topic: topic, Head: head, Entries: entries}, nil
}

func formatPostHeader(p Post) string {
	author := p.Author
	if author == "" {
		author = "?"
	}
	kind := p.Kind
	if kind == "" {
		kind = "post"
	}
	var meta []string
	if p.ReplyTo != nil {
		meta = append(meta, fmt.Sprintf("re:#%d", *p.ReplyTo))
	}
	if p.TaskID != nil {
		meta = append(meta, fmt.Sprintf("task:#%d", *p.TaskID))
	}
	metaS := ""
	if len(meta) > 0 {
		metaS = " (" + strings.Join(meta, " ") + ")"
	}
	return fmt.Sprintf("#%d [%s] %s (%s)%s", p.Seq, p.Time, author, kind, metaS)
}

func normalizePreview(opts ReadOpts) ReadOpts {
	if opts.PreviewChars == 0 {
		opts.PreviewChars = 240
	}
	return opts
}

// FormatRead renders board.py read text output (including trailing newline).
func FormatRead(res ReadResult, opts ReadOpts) string {
	topic := res.Topic
	if res.Entries == nil {
		return fmt.Sprintf("（话题 %s 暂无看板记录）\n", topic)
	}
	if len(res.Entries) == 0 {
		return fmt.Sprintf("（看板 %s 无新记录，head=#%d）\n", topic, res.Head)
	}
	opts = normalizePreview(opts)
	rendered := make([]string, 0, len(res.Entries))
	for _, p := range res.Entries {
		hdr := formatPostHeader(p)
		if opts.Compact {
			rendered = append(rendered, fmt.Sprintf("%s: %s", hdr, compactText(p.Body, opts.PreviewChars)))
		} else {
			if strings.Contains(p.Body, "\n") {
				rendered = append(rendered, hdr+":\n"+p.Body)
			} else {
				rendered = append(rendered, hdr+": "+p.Body)
			}
		}
	}
	omitted := 0
	if opts.MaxChars > 0 {
		kept := make([]string, 0, len(rendered))
		used := 0
		for i := len(rendered) - 1; i >= 0; i-- {
			block := rendered[i]
			blen := utf8.RuneCountInString(block)
			if used+blen+2 > opts.MaxChars && len(kept) > 0 {
				omitted++
				continue
			}
			kept = append(kept, block)
			used += blen + 2
		}
		for i, j := 0, len(kept)-1; i < j; i, j = i+1, j-1 {
			kept[i], kept[j] = kept[j], kept[i]
		}
		rendered = kept
	}
	note := ""
	if omitted > 0 {
		note = fmt.Sprintf("（另有 %d 条较早帖子因字符预算折叠，可用 --seq N 或 --since 查看）", omitted)
	}
	header := fmt.Sprintf("# 看板 %s（head=#%d，显示 %d 条）%s", topic, res.Head, len(rendered), note)
	sep := "\n---\n"
	if opts.Compact {
		sep = "\n"
	}
	return header + "\n" + strings.Join(rendered, sep) + "\n"
}

// FormatReadJSON renders board.py read --json output (including trailing newline).
func FormatReadJSON(res ReadResult, compact bool) string {
	type entry struct {
		Seq     int    `json:"seq"`
		Time    string `json:"time"`
		From    string `json:"from"`
		Topic   string `json:"topic"`
		Kind    string `json:"kind"`
		ReplyTo *int   `json:"reply_to"`
		TaskID  *int   `json:"task_id"`
		Text    string `json:"text"`
		Body    string `json:"body"`
	}
	type payload struct {
		Topic   string  `json:"topic"`
		Head    int     `json:"head"`
		Entries []entry `json:"entries"`
	}
	if res.Entries == nil {
		return pyMarshal(payload{Topic: res.Topic, Head: 0, Entries: []entry{}}, -1) + "\n"
	}
	entries := make([]entry, 0, len(res.Entries))
	for _, p := range res.Entries {
		text := p.Body
		if compact {
			text = compactText(p.Body, 1200)
		}
		entries = append(entries, entry{
			Seq: p.Seq, Time: p.Time, From: p.Author, Topic: p.Topic, Kind: p.Kind,
			ReplyTo: p.ReplyTo, TaskID: p.TaskID, Text: text, Body: p.Body,
		})
	}
	return pyMarshal(payload{Topic: res.Topic, Head: res.Head, Entries: entries}, 2) + "\n"
}

func zeroStatusCounts() map[string]int {
	m := make(map[string]int, len(validTaskStatuses))
	for _, s := range validTaskStatuses {
		m[s] = 0
	}
	return m
}

// GetStats mirrors board.py stats.
func GetStats(rootDir string, sinceSeq int) (Stats, error) {
	topic := topicName(rootDir)
	dbPath := filepath.Join(rootDir, "board.db")
	jsonlPath := filepath.Join(rootDir, "board.jsonl")
	if !fileExists(dbPath) && !fileExists(jsonlPath) {
		return Stats{
			Topic:     topic,
			Head:      0,
			Posts:     0,
			Kinds:     map[string]int{},
			Tasks:     zeroStatusCounts(),
			Converged: false,
		}, nil
	}
	h, err := openBoard(rootDir)
	if err != nil {
		return Stats{}, err
	}
	defer h.Close()
	ctx := context.Background()
	var head, total int
	if err := h.conn.QueryRowContext(ctx, "SELECT COALESCE(MAX(seq), 0), COUNT(*) FROM posts").Scan(&head, &total); err != nil {
		return Stats{}, err
	}
	kinds := make(map[string]int)
	krows, err := h.conn.QueryContext(ctx, "SELECT kind, COUNT(*) AS n FROM posts GROUP BY kind")
	if err != nil {
		return Stats{}, err
	}
	for krows.Next() {
		var k string
		var n int
		if err := krows.Scan(&k, &n); err != nil {
			krows.Close()
			return Stats{}, err
		}
		kinds[k] = n
	}
	if err := krows.Err(); err != nil {
		krows.Close()
		return Stats{}, err
	}
	krows.Close()
	tasks := zeroStatusCounts()
	trows, err := h.conn.QueryContext(ctx, "SELECT status, COUNT(*) AS n FROM tasks GROUP BY status")
	if err != nil {
		return Stats{}, err
	}
	for trows.Next() {
		var st string
		var n int
		if err := trows.Scan(&st, &n); err != nil {
			trows.Close()
			return Stats{}, err
		}
		if _, ok := tasks[st]; ok {
			tasks[st] = n
		}
	}
	if err := trows.Err(); err != nil {
		trows.Close()
		return Stats{}, err
	}
	trows.Close()
	var convSeq int
	err = h.conn.QueryRowContext(ctx, "SELECT seq FROM posts WHERE seq > ? AND (kind='converge' OR (kind='announce' AND body LIKE '%[CONVERGE]%')) ORDER BY seq DESC LIMIT 1", sinceSeq).Scan(&convSeq)
	converged := false
	var convergeSeq *int
	if err == nil {
		converged = true
		convergeSeq = &convSeq
	} else if err != sql.ErrNoRows {
		return Stats{}, err
	}
	return Stats{
		Topic:       topic,
		Head:        head,
		Posts:       total,
		Kinds:       kinds,
		Tasks:       tasks,
		Converged:   converged,
		ConvergeSeq: convergeSeq,
	}, nil
}

// ReadUnreadReplies returns posts after sinceSeq authored by other peers that either
// reply_to a post authored by workerTopic or mention @roleTag / @workerTopic in body.
func ReadUnreadReplies(rootDir, workerTopic, roleTag string, sinceSeq int) ([]Post, int, error) {
	res, err := Read(rootDir, ReadOpts{})
	if err != nil || len(res.Entries) == 0 {
		return nil, sinceSeq, err
	}
	ownSeqs := make(map[int]bool)
	for _, p := range res.Entries {
		if p.Topic == workerTopic || p.Author == workerTopic {
			ownSeqs[p.Seq] = true
		}
	}
	tagMention := ""
	if t := strings.TrimSpace(roleTag); t != "" {
		tagMention = "@" + strings.ToLower(t)
	}
	topicMention := ""
	if w := strings.TrimSpace(workerTopic); w != "" {
		topicMention = "@" + strings.ToLower(w)
	}
	maxSeq := sinceSeq
	var matched []Post
	for _, p := range res.Entries {
		if p.Seq <= sinceSeq {
			continue
		}
		if p.Seq > maxSeq {
			maxSeq = p.Seq
		}
		if p.Topic == workerTopic || p.Author == workerTopic {
			continue
		}
		targeted := false
		if p.ReplyTo != nil && ownSeqs[*p.ReplyTo] {
			targeted = true
		}
		if !targeted && (tagMention != "" || topicMention != "") {
			lowerBody := strings.ToLower(p.Body)
			if (tagMention != "" && strings.Contains(lowerBody, tagMention)) ||
				(topicMention != "" && strings.Contains(lowerBody, topicMention)) {
				targeted = true
			}
		}
		if targeted {
			matched = append(matched, p)
		}
	}
	return matched, maxSeq, nil
}

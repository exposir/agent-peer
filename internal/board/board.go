package board

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/rand"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	_ "modernc.org/sqlite"
)

var validTaskStatuses = []string{"open", "claimed", "proved", "refuted", "split"}

var verifyTimeout = 300 * time.Second

type bErr struct {
	msg      string
	sentinel error
}

func (e *bErr) Error() string { return e.msg }
func (e *bErr) Unwrap() error { return e.sentinel }

func errf(format string, a ...any) error { return &bErr{msg: fmt.Sprintf(format, a...)} }
func conflictf(format string, a ...any) error {
	return &bErr{msg: fmt.Sprintf(format, a...), sentinel: ErrConflict}
}
func verifyf(format string, a ...any) error {
	return &bErr{msg: fmt.Sprintf(format, a...), sentinel: ErrVerifyFailed}
}

func nowISO() string {
	return time.Now().Format("2006-01-02T15:04:05-07:00")
}

func compactText(text string, limit int) string {
	one := strings.Join(strings.Fields(text), " ")
	if limit > 0 {
		r := []rune(one)
		if len(r) > limit {
			n := limit - 1
			if n < 1 {
				n = 1
			}
			return string(r[:n]) + "…"
		}
	}
	return one
}

func topicName(rootDir string) string {
	c := filepath.Clean(rootDir)
	b := filepath.Base(c)
	if b == "." || b == string(filepath.Separator) {
		return ""
	}
	return b
}

func fileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func isBusy(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "locked") || strings.Contains(msg, "busy")
}

func backoff(attempt int) {
	d := math.Min(0.25, 0.01*float64(attempt)) + rand.Float64()*0.02
	time.Sleep(time.Duration(d * float64(time.Second)))
}

type handle struct {
	root string
	db   *sql.DB
	conn *sql.Conn
}

func (h *handle) Close() {
	if h.conn != nil {
		_ = h.conn.Close()
	}
	if h.db != nil {
		_ = h.db.Close()
	}
}

func openHandle(rootDir string) (*handle, error) {
	if err := os.MkdirAll(rootDir, 0o755); err != nil {
		return nil, err
	}
	dbPath := filepath.Join(rootDir, "board.db")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	conn, err := db.Conn(context.Background())
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	h := &handle{root: rootDir, db: db, conn: conn}
	ctx := context.Background()
	if _, err := conn.ExecContext(ctx, "PRAGMA busy_timeout=30000"); err != nil {
		h.Close()
		return nil, err
	}
	var jm string
	if err := conn.QueryRowContext(ctx, "PRAGMA journal_mode=WAL").Scan(&jm); err != nil {
		h.Close()
		return nil, err
	}
	if _, err := conn.ExecContext(ctx, "PRAGMA synchronous=NORMAL"); err != nil {
		h.Close()
		return nil, err
	}
	if _, err := conn.ExecContext(ctx, "PRAGMA foreign_keys=ON"); err != nil {
		h.Close()
		return nil, err
	}
	return h, nil
}

func withTx[T any](h *handle, fn func(*sql.Conn) (T, error)) (T, error) {
	var zero T
	deadline := time.Now().Add(30 * time.Second)
	attempt := 0
	ctx := context.Background()
	for {
		if _, err := h.conn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
			if isBusy(err) && time.Now().Before(deadline) {
				attempt++
				backoff(attempt)
				continue
			}
			return zero, err
		}
		res, ferr := fn(h.conn)
		if ferr != nil {
			_, _ = h.conn.ExecContext(ctx, "ROLLBACK")
			if isBusy(ferr) && time.Now().Before(deadline) {
				attempt++
				backoff(attempt)
				continue
			}
			return zero, ferr
		}
		if _, cerr := h.conn.ExecContext(ctx, "COMMIT"); cerr != nil {
			_, _ = h.conn.ExecContext(ctx, "ROLLBACK")
			if isBusy(cerr) && time.Now().Before(deadline) {
				attempt++
				backoff(attempt)
				continue
			}
			return zero, cerr
		}
		return res, nil
	}
}

type legacyPost struct {
	Seq     *json.Number
	Time    any
	From    any
	Author  any
	Topic   any
	Kind    any
	ReplyTo any
	TaskID  any
	Body    any
	Text    any
}

func pyTruthy(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case string:
		return x != ""
	case json.Number:
		if i, err := x.Int64(); err == nil {
			return i != 0
		}
		if f, err := x.Float64(); err == nil {
			return f != 0
		}
		return x.String() != ""
	case float64:
		return x != 0
	}
	return true
}

func pyStr(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	case json.Number:
		return x.String()
	case bool:
		if x {
			return "True"
		}
		return "False"
	case float64:
		return strconv.FormatFloat(x, 'g', -1, 64)
	}
	return fmt.Sprint(v)
}

func anyIntPtr(v any) *int {
	switch x := v.(type) {
	case nil:
		return nil
	case json.Number:
		if i, err := x.Int64(); err == nil {
			n := int(i)
			return &n
		}
		if f, err := x.Float64(); err == nil {
			n := int(f)
			return &n
		}
	case float64:
		n := int(x)
		return &n
	case bool:
		n := 0
		if x {
			n = 1
		}
		return &n
	case string:
		if n, err := strconv.Atoi(strings.TrimSpace(x)); err == nil {
			return &n
		}
	}
	return nil
}

func ensureSchema(h *handle) error {
	rootDir := h.root
	dbPath := filepath.Join(rootDir, "board.db")
	jsonlPath := filepath.Join(rootDir, "board.jsonl")
	_ = dbPath
	_, err := withTx(h, func(c *sql.Conn) (struct{}, error) {
		ctx := context.Background()
		stmts := []string{
			`CREATE TABLE IF NOT EXISTS posts (
				seq      INTEGER PRIMARY KEY AUTOINCREMENT,
				time     TEXT NOT NULL,
				author   TEXT NOT NULL,
				topic    TEXT NOT NULL,
				kind     TEXT NOT NULL DEFAULT 'post',
				reply_to INTEGER,
				task_id  INTEGER,
				body     TEXT NOT NULL
			)`,
			`CREATE INDEX IF NOT EXISTS idx_posts_kind ON posts(kind)`,
			`CREATE INDEX IF NOT EXISTS idx_posts_task ON posts(task_id)`,
			`CREATE TABLE IF NOT EXISTS tasks (
				id         INTEGER PRIMARY KEY AUTOINCREMENT,
				parent_id  INTEGER,
				title      TEXT NOT NULL,
				body       TEXT NOT NULL DEFAULT '',
				status     TEXT NOT NULL DEFAULT 'open',
				owner      TEXT NOT NULL DEFAULT '',
				result     TEXT NOT NULL DEFAULT '',
				verify_cmd TEXT NOT NULL DEFAULT '',
				verify_cwd TEXT NOT NULL DEFAULT '',
				depends_on TEXT NOT NULL DEFAULT '',
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			)`,
		}
		for _, s := range stmts {
			if _, err := c.ExecContext(ctx, s); err != nil {
				return struct{}{}, err
			}
		}
		rows, err := c.QueryContext(ctx, "PRAGMA table_info(tasks)")
		if err != nil {
			return struct{}{}, err
		}
		hasVerifyCWD := false
		hasDependsOn := false
		for rows.Next() {
			var cid int
			var name, ctype string
			var notnull int
			var dflt sql.NullString
			var pk int
			if err := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); err != nil {
				rows.Close()
				return struct{}{}, err
			}
			if name == "verify_cwd" {
				hasVerifyCWD = true
			}
			if name == "depends_on" {
				hasDependsOn = true
			}
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return struct{}{}, err
		}
		rows.Close()
		if !hasVerifyCWD {
			if _, err := c.ExecContext(ctx, "ALTER TABLE tasks ADD COLUMN verify_cwd TEXT NOT NULL DEFAULT ''"); err != nil {
				return struct{}{}, err
			}
		}
		if !hasDependsOn {
			if _, err := c.ExecContext(ctx, "ALTER TABLE tasks ADD COLUMN depends_on TEXT NOT NULL DEFAULT ''"); err != nil {
				return struct{}{}, err
			}
		}
		if _, err := c.ExecContext(ctx, "CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status)"); err != nil {
			return struct{}{}, err
		}
		if _, err := c.ExecContext(ctx, "CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id)"); err != nil {
			return struct{}{}, err
		}
		var cnt int
		if err := c.QueryRowContext(ctx, "SELECT COUNT(*) FROM posts").Scan(&cnt); err != nil {
			return struct{}{}, err
		}
		if cnt == 0 && fileExists(jsonlPath) {
			raw, err := os.ReadFile(jsonlPath)
			if err != nil {
				return struct{}{}, err
			}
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
				seqVal, hasSeq := o["seq"]
				ts := nowISO()
				if pyTruthy(o["time"]) {
					ts = pyStr(o["time"])
				}
				author := "?"
				if pyTruthy(o["from"]) {
					author = pyStr(o["from"])
				} else if pyTruthy(o["author"]) {
					author = pyStr(o["author"])
				}
				topic := topicName(rootDir)
				if pyTruthy(o["topic"]) {
					topic = pyStr(o["topic"])
				}
				kind := "post"
				if pyTruthy(o["kind"]) {
					kind = pyStr(o["kind"])
				}
				replyTo := anyIntPtr(o["reply_to"])
				taskID := anyIntPtr(o["task_id"])
				body := ""
				if bv, ok := o["body"]; ok && bv != nil {
					body = pyStr(bv)
				} else if pyTruthy(o["text"]) {
					body = pyStr(o["text"])
				}
				seqInt := 0
				if hasSeq {
					if num, ok := seqVal.(json.Number); ok {
						if i, err := num.Int64(); err == nil && i > 0 {
							seqInt = int(i)
						}
					}
				}
				if seqInt > 0 {
					if _, err := c.ExecContext(ctx, "INSERT OR IGNORE INTO posts(seq, time, author, topic, kind, reply_to, task_id, body) VALUES(?,?,?,?,?,?,?,?)", seqInt, ts, author, topic, kind, nullInt(replyTo), nullInt(taskID), body); err != nil {
						return struct{}{}, err
					}
					if seqInt > maxSeq {
						maxSeq = seqInt
					}
				} else {
					if _, err := c.ExecContext(ctx, "INSERT INTO posts(time, author, topic, kind, reply_to, task_id, body) VALUES(?,?,?,?,?,?,?)", ts, author, topic, kind, nullInt(replyTo), nullInt(taskID), body); err != nil {
						return struct{}{}, err
					}
				}
			}
			if maxSeq > 0 {
				if _, err := c.ExecContext(ctx, "INSERT OR REPLACE INTO sqlite_sequence(name, seq) VALUES('posts', MAX(?, COALESCE((SELECT seq FROM sqlite_sequence WHERE name='posts'), 0)))", maxSeq); err != nil {
					return struct{}{}, err
				}
			}
		}
		return struct{}{}, nil
	})
	return err
}

func openBoard(rootDir string) (*handle, error) {
	h, err := openHandle(rootDir)
	if err != nil {
		return nil, err
	}
	if err := ensureSchema(h); err != nil {
		h.Close()
		return nil, err
	}
	return h, nil
}

func nullInt(p *int) any {
	if p == nil {
		return nil
	}
	return *p
}

// ---------- Python-compatible JSON serialization ----------

func pyQuote(s string) string {
	var sb strings.Builder
	sb.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"':
			sb.WriteString(`\"`)
		case '\\':
			sb.WriteString(`\\`)
		case '\b':
			sb.WriteString(`\b`)
		case '\f':
			sb.WriteString(`\f`)
		case '\n':
			sb.WriteString(`\n`)
		case '\r':
			sb.WriteString(`\r`)
		case '\t':
			sb.WriteString(`\t`)
		default:
			if r < 0x20 {
				sb.WriteString(fmt.Sprintf(`\u%04x`, r))
			} else {
				sb.WriteRune(r)
			}
		}
	}
	sb.WriteByte('"')
	return sb.String()
}

// pyMarshal mirrors json.dumps(ensure_ascii=False) formatting. indent < 0 means compact.
func pyMarshal(v any, indent int) string {
	var sb strings.Builder
	pyWrite(&sb, reflect.ValueOf(v), indent, 0)
	return sb.String()
}

func pyWrite(sb *strings.Builder, v reflect.Value, indent, level int) {
	if !v.IsValid() {
		sb.WriteString("null")
		return
	}
	for v.Kind() == reflect.Interface || v.Kind() == reflect.Pointer {
		if v.IsNil() {
			sb.WriteString("null")
			return
		}
		v = v.Elem()
	}
	switch v.Kind() {
	case reflect.String:
		sb.WriteString(pyQuote(v.String()))
	case reflect.Bool:
		if v.Bool() {
			sb.WriteString("true")
		} else {
			sb.WriteString("false")
		}
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		sb.WriteString(strconv.FormatInt(v.Int(), 10))
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		sb.WriteString(strconv.FormatUint(v.Uint(), 10))
	case reflect.Float32, reflect.Float64:
		sb.WriteString(strconv.FormatFloat(v.Float(), 'g', -1, 64))
	case reflect.Slice, reflect.Array:
		if v.Kind() == reflect.Slice && v.IsNil() {
			sb.WriteString("[]")
			return
		}
		n := v.Len()
		if n == 0 {
			sb.WriteString("[]")
			return
		}
		if indent < 0 {
			sb.WriteByte('[')
			for i := 0; i < n; i++ {
				if i > 0 {
					sb.WriteString(", ")
				}
				pyWrite(sb, v.Index(i), indent, level)
			}
			sb.WriteByte(']')
			return
		}
		sb.WriteString("[\n")
		for i := 0; i < n; i++ {
			sb.WriteString(strings.Repeat(" ", (level+1)*indent))
			pyWrite(sb, v.Index(i), indent, level+1)
			if i < n-1 {
				sb.WriteByte(',')
			}
			sb.WriteByte('\n')
		}
		sb.WriteString(strings.Repeat(" ", level*indent))
		sb.WriteByte(']')
	case reflect.Map:
		keys := v.MapKeys()
		sort.Slice(keys, func(i, j int) bool { return fmt.Sprint(keys[i].Interface()) < fmt.Sprint(keys[j].Interface()) })
		if len(keys) == 0 {
			sb.WriteString("{}")
			return
		}
		if indent < 0 {
			sb.WriteByte('{')
			for i, k := range keys {
				if i > 0 {
					sb.WriteString(", ")
				}
				sb.WriteString(pyQuote(fmt.Sprint(k.Interface())))
				sb.WriteString(": ")
				pyWrite(sb, v.MapIndex(k), indent, level)
			}
			sb.WriteByte('}')
			return
		}
		sb.WriteString("{\n")
		for i, k := range keys {
			sb.WriteString(strings.Repeat(" ", (level+1)*indent))
			sb.WriteString(pyQuote(fmt.Sprint(k.Interface())))
			sb.WriteString(": ")
			pyWrite(sb, v.MapIndex(k), indent, level+1)
			if i < len(keys)-1 {
				sb.WriteByte(',')
			}
			sb.WriteByte('\n')
		}
		sb.WriteString(strings.Repeat(" ", level*indent))
		sb.WriteByte('}')
	case reflect.Struct:
		t := v.Type()
		type kv struct {
			name  string
			value reflect.Value
		}
		var pairs []kv
		for i := 0; i < t.NumField(); i++ {
			f := t.Field(i)
			if f.PkgPath != "" {
				continue
			}
			tag := f.Tag.Get("json")
			if tag == "-" {
				continue
			}
			name := f.Name
			omitempty := false
			if tag != "" {
				parts := strings.Split(tag, ",")
				if parts[0] != "" {
					name = parts[0]
				}
				for _, p := range parts[1:] {
					if p == "omitempty" {
						omitempty = true
					}
				}
			}
			fv := v.Field(i)
			if omitempty && fv.IsZero() {
				continue
			}
			pairs = append(pairs, kv{name, fv})
		}
		if len(pairs) == 0 {
			sb.WriteString("{}")
			return
		}
		if indent < 0 {
			sb.WriteByte('{')
			for i, p := range pairs {
				if i > 0 {
					sb.WriteString(", ")
				}
				sb.WriteString(pyQuote(p.name))
				sb.WriteString(": ")
				pyWrite(sb, p.value, indent, level)
			}
			sb.WriteByte('}')
			return
		}
		sb.WriteString("{\n")
		for i, p := range pairs {
			sb.WriteString(strings.Repeat(" ", (level+1)*indent))
			sb.WriteString(pyQuote(p.name))
			sb.WriteString(": ")
			pyWrite(sb, p.value, indent, level+1)
			if i < len(pairs)-1 {
				sb.WriteByte(',')
			}
			sb.WriteByte('\n')
		}
		sb.WriteString(strings.Repeat(" ", level*indent))
		sb.WriteByte('}')
	default:
		sb.WriteString("null")
	}
}

// ---------- mirrors ----------

type mirrorRecord struct {
	Seq     int    `json:"seq"`
	Time    string `json:"time"`
	From    string `json:"from"`
	Topic   string `json:"topic"`
	Kind    string `json:"kind"`
	Text    string `json:"text"`
	ReplyTo *int   `json:"reply_to,omitempty"`
	TaskID  *int   `json:"task_id,omitempty"`
	FullLen int    `json:"full_len,omitempty"`
}

func withMirrorLock(rootDir string, fn func() error) error {
	lockPath := filepath.Join(rootDir, ".board.mirror.lock")
	lf, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	defer lf.Close()
	for {
		err = syscall.Flock(int(lf.Fd()), syscall.LOCK_EX)
		if err == syscall.EINTR {
			continue
		}
		break
	}
	if err != nil {
		return err
	}
	defer func() { _ = syscall.Flock(int(lf.Fd()), syscall.LOCK_UN) }()
	return fn()
}

func mirrorJSONL(rootDir string, p Post) error {
	preview := compactText(p.Body, 1200)
	rec := mirrorRecord{
		Seq:     p.Seq,
		Time:    p.Time,
		From:    p.Author,
		Topic:   p.Topic,
		Kind:    p.Kind,
		Text:    preview,
		ReplyTo: p.ReplyTo,
		TaskID:  p.TaskID,
	}
	bodyLen := utf8.RuneCountInString(p.Body)
	if bodyLen > utf8.RuneCountInString(preview) {
		rec.FullLen = bodyLen
	}
	line := pyMarshal(rec, -1) + "\n"
	return withMirrorLock(rootDir, func() error {
		f, err := os.OpenFile(filepath.Join(rootDir, "board.jsonl"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
		if err != nil {
			return err
		}
		if _, err := f.WriteString(line); err != nil {
			f.Close()
			return err
		}
		return f.Close()
	})
}

const taskCols = "id, parent_id, depends_on, title, body, status, owner, result, verify_cmd, verify_cwd, created_at, updated_at"

func parseDependsOn(raw string) []int {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	seen := map[int]bool{}
	var out []int
	for _, part := range strings.Split(raw, ",") {
		part = strings.TrimSpace(part)
		part = strings.TrimPrefix(part, "T#")
		part = strings.TrimPrefix(part, "#")
		if part == "" {
			continue
		}
		n, err := strconv.Atoi(part)
		if err != nil || n <= 0 || seen[n] {
			continue
		}
		seen[n] = true
		out = append(out, n)
	}
	sort.Ints(out)
	return out
}

func formatDependsOn(ids []int) string {
	if len(ids) == 0 {
		return ""
	}
	seen := map[int]bool{}
	clean := make([]int, 0, len(ids))
	for _, n := range ids {
		if n > 0 && !seen[n] {
			seen[n] = true
			clean = append(clean, n)
		}
	}
	sort.Ints(clean)
	parts := make([]string, len(clean))
	for i, n := range clean {
		parts[i] = strconv.Itoa(n)
	}
	return strings.Join(parts, ",")
}

func formatDepRefs(ids []int) string {
	if len(ids) == 0 {
		return ""
	}
	parts := make([]string, len(ids))
	for i, n := range ids {
		parts[i] = fmt.Sprintf("#%d", n)
	}
	return strings.Join(parts, ",")
}

func taskDepsReady(ctx context.Context, q interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}, deps []int) (ready bool, pending []int, refuted []int, err error) {
	if len(deps) == 0 {
		return true, nil, nil, nil
	}
	ph := make([]string, len(deps))
	args := make([]any, len(deps))
	for i, id := range deps {
		ph[i] = "?"
		args[i] = id
	}
	rows, err := q.QueryContext(ctx, "SELECT id, status FROM tasks WHERE id IN ("+strings.Join(ph, ",")+")", args...)
	if err != nil {
		return false, nil, nil, err
	}
	defer rows.Close()
	statusByID := make(map[int]string, len(deps))
	for rows.Next() {
		var id int
		var st string
		if err := rows.Scan(&id, &st); err != nil {
			return false, nil, nil, err
		}
		statusByID[id] = st
	}
	if err := rows.Err(); err != nil {
		return false, nil, nil, err
	}
	for _, id := range deps {
		st := statusByID[id]
		if st == "proved" {
			continue
		}
		if st == "refuted" {
			refuted = append(refuted, id)
		} else {
			pending = append(pending, id)
		}
	}
	return len(pending) == 0 && len(refuted) == 0, pending, refuted, nil
}

func scanTaskRow(sc interface{ Scan(...any) error }) (Task, error) {
	var t Task
	var parent sql.NullInt64
	var dependsRaw string
	err := sc.Scan(&t.ID, &parent, &dependsRaw, &t.Title, &t.Body, &t.Status, &t.Owner, &t.Result, &t.VerifyCmd, &t.VerifyCWD, &t.CreatedAt, &t.UpdatedAt)
	if parent.Valid {
		v := int(parent.Int64)
		t.ParentID = &v
	}
	t.DependsOn = parseDependsOn(dependsRaw)
	return t, err
}

func queryTasks(ctx context.Context, q interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}, query string, args ...any) ([]Task, error) {
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	tasks := make([]Task, 0)
	for rows.Next() {
		t, err := scanTaskRow(rows)
		if err != nil {
			return nil, err
		}
		tasks = append(tasks, t)
	}
	return tasks, rows.Err()
}

func getTask(ctx context.Context, q interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}, id int) (Task, error) {
	return scanTaskRow(q.QueryRowContext(ctx, "SELECT "+taskCols+" FROM tasks WHERE id=?", id))
}

type mirrorCounts struct {
	Open    int `json:"open"`
	Claimed int `json:"claimed"`
	Proved  int `json:"proved"`
	Refuted int `json:"refuted"`
	Split   int `json:"split"`
}

type mirrorTasksPayload struct {
	Topic     string       `json:"topic"`
	UpdatedAt string       `json:"updated_at"`
	Counts    mirrorCounts `json:"counts"`
	Total     int          `json:"total"`
	Tasks     []Task       `json:"tasks"`
}

func mirrorTasksJSON(h *handle) error {
	return withMirrorLock(h.root, func() error {
		ctx := context.Background()
		tasks, err := queryTasks(ctx, h.conn, "SELECT "+taskCols+" FROM tasks ORDER BY id ASC")
		if err != nil {
			return err
		}
		c := mirrorCounts{}
		for _, t := range tasks {
			switch t.Status {
			case "open":
				c.Open++
			case "claimed":
				c.Claimed++
			case "proved":
				c.Proved++
			case "refuted":
				c.Refuted++
			case "split":
				c.Split++
			}
		}
		payload := mirrorTasksPayload{
			Topic:     topicName(h.root),
			UpdatedAt: nowISO(),
			Counts:    c,
			Total:     len(tasks),
			Tasks:     tasks,
		}
		out := pyMarshal(payload, 2) + "\n"
		tmp := filepath.Join(h.root, fmt.Sprintf(".tasks.json.tmp.%d", os.Getpid()))
		if err := os.WriteFile(tmp, []byte(out), 0o644); err != nil {
			return err
		}
		if err := os.Rename(tmp, filepath.Join(h.root, "tasks.json")); err != nil {
			_ = os.Remove(tmp)
			return err
		}
		return nil
	})
}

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

// Read mirrors board.py read.
func Read(rootDir string, opts ReadOpts) (ReadResult, error) {
	topic := topicName(rootDir)
	dbPath := filepath.Join(rootDir, "board.db")
	jsonlPath := filepath.Join(rootDir, "board.jsonl")
	if !fileExists(dbPath) && !fileExists(jsonlPath) {
		return ReadResult{Topic: topic, Head: 0, Entries: nil}, nil
	}
	h, err := openBoard(rootDir)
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

// TaskAdd mirrors board.py task-add without explicit DAG dependencies.
func TaskAdd(rootDir, title, body string, parentID *int, verifyCmd, verifyCWD, author, topic string, noPost bool) (int, error) {
	return TaskAddDeps(rootDir, title, body, parentID, nil, verifyCmd, verifyCWD, author, topic, noPost)
}

// TaskAddDeps adds a task with optional DAG dependency IDs (all must exist; guaranteed acyclic by autoincrement order).
func TaskAddDeps(rootDir, title, body string, parentID *int, dependsOn []int, verifyCmd, verifyCWD, author, topic string, noPost bool) (int, error) {
	title = strings.TrimSpace(title)
	if title == "" {
		return 0, errf("task add 需要标题")
	}
	if author == "" {
		author = "coordinator"
	}
	if topic == "" {
		topic = topicName(rootDir)
	}
	h, err := openBoard(rootDir)
	if err != nil {
		return 0, err
	}
	defer h.Close()
	depNorm := parseDependsOn(formatDependsOn(dependsOn))
	depCSV := formatDependsOn(depNorm)
	ts := nowISO()
	tid, err := withTx(h, func(c *sql.Conn) (int, error) {
		ctx := context.Background()
		if parentID != nil {
			var exists int
			err := c.QueryRowContext(ctx, "SELECT id FROM tasks WHERE id=?", *parentID).Scan(&exists)
			if err == sql.ErrNoRows {
				return 0, errf("父任务 #%d 不存在", *parentID)
			}
			if err != nil {
				return 0, err
			}
		}
		for _, depID := range depNorm {
			var exists int
			err := c.QueryRowContext(ctx, "SELECT id FROM tasks WHERE id=?", depID).Scan(&exists)
			if err == sql.ErrNoRows {
				return 0, errf("前置依赖任务 #%d 不存在", depID)
			}
			if err != nil {
				return 0, err
			}
		}
		res, err := c.ExecContext(ctx, "INSERT INTO tasks(parent_id, depends_on, title, body, status, owner, result, verify_cmd, verify_cwd, created_at, updated_at) VALUES(?,?,?,?,'open','','',?,?,?,?)", nullInt(parentID), depCSV, title, body, verifyCmd, verifyCWD, ts, ts)
		if err != nil {
			return 0, err
		}
		id, err := res.LastInsertId()
		return int(id), err
	})
	if err != nil {
		return 0, err
	}
	if !noPost {
		var metaParts []string
		if parentID != nil {
			metaParts = append(metaParts, fmt.Sprintf("子任务，parent=#%d", *parentID))
		}
		if len(depNorm) > 0 {
			metaParts = append(metaParts, fmt.Sprintf("after=%s", formatDepRefs(depNorm)))
		}
		pnote := ""
		if len(metaParts) > 0 {
			pnote = "（" + strings.Join(metaParts, "，") + "）"
		}
		text := fmt.Sprintf("新增任务 T#%d%s: %s", tid, pnote, title)
		if body != "" {
			text += "\n" + body
		}
		if _, err := insertPost(h, author, topic, "task", text, nil, &tid); err != nil {
			return 0, err
		}
	}
	if err := mirrorTasksJSON(h); err != nil {
		return 0, err
	}
	return tid, nil
}

// TaskClaim mirrors board.py task-claim, enforcing DAG depends_on readiness atomically.
func TaskClaim(rootDir, owner, topic string, taskID *int) (Task, error) {
	owner = strings.TrimSpace(owner)
	if owner == "" {
		return Task{}, errf("task claim 需要 --owner")
	}
	if topic == "" {
		topic = topicName(rootDir)
	}
	h, err := openBoard(rootDir)
	if err != nil {
		return Task{}, err
	}
	defer h.Close()
	ts := nowISO()
	type claimRes struct {
		task     Task
		found    bool
		blockMsg string
	}
	cr, err := withTx(h, func(c *sql.Conn) (claimRes, error) {
		ctx := context.Background()
		if taskID != nil {
			cur, gerr := getTask(ctx, c, *taskID)
			if gerr == sql.ErrNoRows {
				return claimRes{found: false}, nil
			}
			if gerr != nil {
				return claimRes{}, gerr
			}
			if cur.Status != "open" {
				return claimRes{found: false}, nil
			}
			ready, pending, refuted, derr := taskDepsReady(ctx, c, cur.DependsOn)
			if derr != nil {
				return claimRes{}, derr
			}
			if !ready {
				var parts []string
				if len(pending) > 0 {
					parts = append(parts, "等待 "+formatDepRefs(pending))
				}
				if len(refuted) > 0 {
					parts = append(parts, "前置已驳回 "+formatDepRefs(refuted))
				}
				return claimRes{found: false, blockMsg: fmt.Sprintf("任务 #%d 前置依赖未就绪（%s）", *taskID, strings.Join(parts, "；"))}, nil
			}
			res, err := c.ExecContext(ctx, "UPDATE tasks SET status='claimed', owner=?, updated_at=? WHERE id=? AND status='open'", owner, ts, *taskID)
			if err != nil {
				return claimRes{}, err
			}
			n, _ := res.RowsAffected()
			if n == 0 {
				return claimRes{found: false}, nil
			}
			t, err := getTask(ctx, c, *taskID)
			if err != nil {
				return claimRes{}, err
			}
			return claimRes{task: t, found: true}, nil
		}
		openTasks, qerr := queryTasks(ctx, c, "SELECT "+taskCols+" FROM tasks WHERE status='open' ORDER BY CASE WHEN parent_id IS NULL THEN 0 ELSE 1 END DESC, id ASC")
		if qerr != nil {
			return claimRes{}, qerr
		}
		blockedCount := 0
		for _, cand := range openTasks {
			ready, _, _, derr := taskDepsReady(ctx, c, cand.DependsOn)
			if derr != nil {
				return claimRes{}, derr
			}
			if !ready {
				blockedCount++
				continue
			}
			res, err := c.ExecContext(ctx, "UPDATE tasks SET status='claimed', owner=?, updated_at=? WHERE id=? AND status='open'", owner, ts, cand.ID)
			if err != nil {
				return claimRes{}, err
			}
			n, _ := res.RowsAffected()
			if n == 0 {
				continue
			}
			t, err := getTask(ctx, c, cand.ID)
			if err != nil {
				return claimRes{}, err
			}
			return claimRes{task: t, found: true}, nil
		}
		if blockedCount > 0 {
			return claimRes{found: false, blockMsg: fmt.Sprintf("当前无依赖已就绪的 open 任务（%d 个任务正等待前置依赖）", blockedCount)}, nil
		}
		return claimRes{found: false}, nil
	})
	if err != nil {
		return Task{}, err
	}
	if !cr.found {
		if cr.blockMsg != "" {
			return Task{}, conflictf("%s", cr.blockMsg)
		}
		if taskID != nil {
			return Task{}, conflictf("任务 #%d 不可认领（不存在或已被认领）", *taskID)
		}
		return Task{}, conflictf("当前没有可认领的 open 任务")
	}
	claimed := cr.task
	if _, err := insertPost(h, owner, topic, "claim", fmt.Sprintf("认领任务 T#%d: %s", claimed.ID, claimed.Title), nil, &claimed.ID); err != nil {
		return Task{}, err
	}
	if err := mirrorTasksJSON(h); err != nil {
		return Task{}, err
	}
	return claimed, nil
}

func envWithNoBytecode() []string {
	env := os.Environ()
	out := make([]string, 0, len(env)+1)
	replaced := false
	for _, e := range env {
		if strings.HasPrefix(e, "PYTHONDONTWRITEBYTECODE=") {
			out = append(out, "PYTHONDONTWRITEBYTECODE=1")
			replaced = true
		} else {
			out = append(out, e)
		}
	}
	if !replaced {
		out = append(out, "PYTHONDONTWRITEBYTECODE=1")
	}
	return out
}

func splitLinesPy(s string) []string {
	var lines []string
	var cur strings.Builder
	r := []rune(s)
	for i := 0; i < len(r); i++ {
		c := r[i]
		switch c {
		case '\r':
			if i+1 < len(r) && r[i+1] == '\n' {
				i++
			}
			lines = append(lines, cur.String())
			cur.Reset()
		case '\n', '\v', '\f', '\x1c', '\x1d', '\x1e', '\x85', '\u2028', '\u2029':
			lines = append(lines, cur.String())
			cur.Reset()
		default:
			cur.WriteRune(c)
		}
	}
	if cur.Len() > 0 {
		lines = append(lines, cur.String())
	}
	return lines
}

// TaskUpdate mirrors board.py task-update, including verify_cmd gating and TOCTOU protection.
func TaskUpdate(rootDir string, taskID int, status, owner, result, topic, fallbackCWD string) (Task, error) {
	if status == "done" {
		status = "proved"
	}
	if status != "proved" && status != "refuted" && status != "open" {
		return Task{}, errf("无效任务状态：%s", status)
	}
	if topic == "" {
		topic = topicName(rootDir)
	}
	h, err := openBoard(rootDir)
	if err != nil {
		return Task{}, err
	}
	defer h.Close()
	ctx := context.Background()
	row0, err := getTask(ctx, h.conn, taskID)
	if err == sql.ErrNoRows {
		return Task{}, errf("任务 #%d 不存在", taskID)
	}
	if err != nil {
		return Task{}, err
	}
	verifyNote := ""
	ranVerify := false
	if status == "proved" && row0.VerifyCmd != "" {
		ranVerify = true
		vcmd := row0.VerifyCmd
		vcwd := row0.VerifyCWD
		if vcwd == "" {
			vcwd = fallbackCWD
		}
		if vcwd == "" {
			vcwd, _ = os.Getwd()
		}
		authorForVerify := owner
		if authorForVerify == "" {
			authorForVerify = row0.Owner
		}
		if authorForVerify == "" {
			authorForVerify = "verify"
		}
		vctx, cancel := context.WithTimeout(context.Background(), verifyTimeout)
		cmd := exec.CommandContext(vctx, "bash", "-lc", vcmd)
		cmd.Dir = vcwd
		cmd.Env = envWithNoBytecode()
		var outb, errb bytes.Buffer
		cmd.Stdout = &outb
		cmd.Stderr = &errb
		runErr := cmd.Run()
		timedOut := vctx.Err() == context.DeadlineExceeded
		cancel()
		if timedOut {
			vmsg := fmt.Sprintf("任务 T#%d 验证命令超时（>300s）：%s", taskID, vcmd)
			if _, err := insertPost(h, authorForVerify, topic, "verify", "FAIL "+vmsg, nil, &taskID); err != nil {
				return Task{}, err
			}
			return Task{}, verifyf("%s", vmsg)
		}
		if runErr != nil {
			var exitErr *exec.ExitError
			if !errors.As(runErr, &exitErr) {
				return Task{}, runErr
			}
		}
		rc := 0
		if runErr != nil {
			var exitErr *exec.ExitError
			errors.As(runErr, &exitErr)
			rc = exitErr.ExitCode()
		}
		vout := outb.String()
		if errb.Len() > 0 {
			vout += "\n" + errb.String()
		}
		vout = strings.TrimSpace(vout)
		if rc != 0 {
			tail := "(no output)"
			if vout != "" {
				lines := splitLinesPy(vout)
				if len(lines) > 20 {
					lines = lines[len(lines)-20:]
				}
				tail = strings.Join(lines, "\n")
			}
			_, _ = insertPost(h, authorForVerify, topic, "verify", fmt.Sprintf("FAIL 任务 T#%d 未通过验证门禁（rc=%d，cmd=%s）：\n%s", taskID, rc, vcmd, tail), nil, &taskID)
			return Task{}, verifyf("任务 T#%d 未通过 verify_cmd（rc=%d），拒绝标记完成：\n%s", taskID, rc, tail)
		}
		verifyNote = fmt.Sprintf("\n[verify PASS: %s]", vcmd)
		if vout != "" {
			verifyNote += "\n" + compactText(vout, 300)
		}
	}

	ts := nowISO()
	type updRes struct {
		state   string
		updated Task
	}
	ur, err := withTx(h, func(c *sql.Conn) (updRes, error) {
		tctx := context.Background()
		row, err := getTask(tctx, c, taskID)
		if err == sql.ErrNoRows {
			return updRes{state: "missing"}, nil
		}
		if err != nil {
			return updRes{}, err
		}
		if ranVerify && (row.Status != row0.Status || row.UpdatedAt != row0.UpdatedAt) {
			return updRes{state: "stale", updated: row}, nil
		}
		newOwner := ""
		if status != "open" {
			newOwner = owner
			if newOwner == "" {
				newOwner = row.Owner
			}
		}
		newRes := row.Result
		if result != "" {
			newRes = result
		}
		res, err := c.ExecContext(tctx, "UPDATE tasks SET status=?, owner=?, result=?, updated_at=? WHERE id=? AND status=? AND updated_at=?", status, newOwner, newRes, ts, taskID, row.Status, row.UpdatedAt)
		if err != nil {
			return updRes{}, err
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			return updRes{state: "stale", updated: row}, nil
		}
		updated, err := getTask(tctx, c, taskID)
		if err != nil {
			return updRes{}, err
		}
		return updRes{state: "ok", updated: updated}, nil
	})
	if err != nil {
		return Task{}, err
	}
	if ur.state == "missing" {
		return Task{}, errf("任务 #%d 不存在", taskID)
	}
	if ur.state == "stale" {
		return Task{}, conflictf("任务 T#%d 在验证期间状态已变更为 %s，拒绝覆盖为 %s", taskID, ur.updated.Status, status)
	}
	updated := ur.updated
	kindMap := map[string]string{"proved": "lemma", "refuted": "counterexample", "open": "task"}
	labelMap := map[string]string{"proved": "已完成", "refuted": "已驳回/证伪", "open": "重新开放"}
	bodyTxt := fmt.Sprintf("任务 T#%d [%s]: %s", updated.ID, labelMap[status], updated.Title)
	if result != "" {
		bodyTxt += "\n" + result
	}
	bodyTxt += verifyNote
	postAuthor := owner
	if postAuthor == "" {
		postAuthor = updated.Owner
	}
	if postAuthor == "" {
		postAuthor = "coordinator"
	}
	if _, err := insertPost(h, postAuthor, topic, kindMap[status], bodyTxt, nil, &updated.ID); err != nil {
		return Task{}, err
	}
	if err := mirrorTasksJSON(h); err != nil {
		return Task{}, err
	}
	return updated, nil
}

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
	ts := nowISO()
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
		if _, err := c.ExecContext(ctx, "UPDATE tasks SET status='split', updated_at=? WHERE id=?", ts, parentID); err != nil {
			return splitRes{}, err
		}
		created := make([]int, 0, len(items))
		for _, it := range items {
			res, err := c.ExecContext(ctx, "INSERT INTO tasks(parent_id, title, body, status, owner, result, verify_cmd, created_at, updated_at) VALUES(?,?,?,'open','','','',?,?)", parentID, it.Title, it.Body, ts, ts)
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
	dbPath := filepath.Join(rootDir, "board.db")
	if !fileExists(dbPath) {
		return zeroStatusCounts(), nil, nil
	}
	h, err := openBoard(rootDir)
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
	sqlStr := "SELECT " + taskCols + " FROM tasks"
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
		ownerS := ""
		if t.Owner != "" {
			ownerS = " @" + t.Owner
		}
		resS := ""
		if t.Result != "" {
			resS = " | " + compactText(t.Result, 140)
		}
		sb.WriteString(fmt.Sprintf("- T#%d [%s]%s%s%s: %s%s\n", t.ID, t.Status, ownerS, parentS, afterS, t.Title, resS))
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
	h, err := openBoard(rootDir)
	if err != nil {
		return Task{}, nil, nil, err
	}
	defer h.Close()
	ctx := context.Background()
	t, err := getTask(ctx, h.conn, taskID)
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

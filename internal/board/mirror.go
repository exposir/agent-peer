// [INPUT]: 依赖标准库 reflect/syscall/os 与同包 handle、Post、Task、queryTasks
// [OUTPUT]: 提供 pyMarshal 确定性 JSON 序列化器及 mirrorJSONL、mirrorTasksJSON 双文件镜像同步器
// [POS]: internal/board 的磁盘只读镜像投影层，确保 SQLite 状态实时落盘到 board.jsonl 与 tasks.json
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package board

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"unicode/utf8"
)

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

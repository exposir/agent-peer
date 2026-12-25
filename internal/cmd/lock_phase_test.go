package cmd

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/exposir/agent-peer/internal/store"
)

func TestWriteLockPhaseStartingPersistsParseableMarker(t *testing.T) {
	lockDir := filepath.Join(t.TempDir(), "topics", "topic-start", "lock")
	if err := os.MkdirAll(lockDir, 0o755); err != nil {
		t.Fatal(err)
	}

	before := time.Now().Unix()
	writeLockPhase(lockDir, "starting", "")
	raw, err := os.ReadFile(filepath.Join(lockDir, "phase"))
	if err != nil {
		t.Fatalf("starting phase file missing: %v", err)
	}
	text := string(raw)
	if !strings.HasPrefix(text, "phase=starting\n") {
		t.Fatalf("unexpected starting phase content: %q", text)
	}
	if strings.Contains(text, "raw_file=") {
		t.Fatalf("starting phase must not carry raw_file: %q", text)
	}
	kv := store.ParseKV(filepath.Join(lockDir, "phase"))
	if kv["phase"] != "starting" {
		t.Fatalf("parsed phase = %q, want starting", kv["phase"])
	}
	updated, err := strconv.ParseInt(kv["updated"], 10, 64)
	if err != nil {
		t.Fatalf("updated is not unix seconds: %q (%v)", kv["updated"], err)
	}
	if updated < before || updated > time.Now().Unix()+1 {
		t.Fatalf("updated = %d outside [%d, now+1]", updated, before)
	}

	writeLockPhase(lockDir, "running", "001-qoder.log")
	kv = store.ParseKV(filepath.Join(lockDir, "phase"))
	if kv["phase"] != "running" || kv["raw_file"] != "001-qoder.log" {
		t.Fatalf("running phase = %+v, want phase=running raw_file=001-qoder.log", kv)
	}

	writeLockPhase("", "starting", "")
}

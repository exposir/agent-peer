package board

import (
	"fmt"
	"testing"
)

func BenchmarkReadUnreadReplies200Posts(b *testing.B) {
	dir := b.TempDir()
	rootPost, err := AppendPost(dir, "root.b1-dev", "root.b1-dev", "finding", "initial implementation", nil, nil)
	if err != nil {
		b.Fatal(err)
	}
	for i := 0; i < 195; i++ {
		_, err := AppendPost(dir, "root.b3-qa", "root.b3-qa", "note", fmt.Sprintf("progress note %d", i), nil, nil)
		if err != nil {
			b.Fatal(err)
		}
	}
	for i := 0; i < 4; i++ {
		_, err := AppendPost(dir, "root.b2-rev", "root.b2-rev", "review", fmt.Sprintf("critique %d", i), &rootPost.Seq, nil)
		if err != nil {
			b.Fatal(err)
		}
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		matched, _, err := ReadUnreadReplies(dir, "root.b1-dev", "dev", rootPost.Seq)
		if err != nil || len(matched) != 4 {
			b.Fatalf("unexpected ReadUnreadReplies len=%d err=%v", len(matched), err)
		}
	}
}

func BenchmarkFailUnsatisfiableTasks50Nodes(b *testing.B) {
	dir := b.TempDir()
	prev, err := TaskAdd(dir, "Root", "", nil, "", "", "coord", "root", true)
	if err != nil {
		b.Fatal(err)
	}
	for i := 1; i < 50; i++ {
		prev, err = TaskAddDeps(dir, fmt.Sprintf("Step %d", i), "", nil, []int{prev}, "", "", "coord", "root", true)
		if err != nil {
			b.Fatal(err)
		}
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		n, err := FailUnsatisfiableTasks(dir, "root")
		if err != nil || n != 0 {
			b.Fatalf("unexpected FailUnsatisfiableTasks n=%d err=%v", n, err)
		}
	}
}

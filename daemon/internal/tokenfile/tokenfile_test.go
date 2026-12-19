package tokenfile

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestEnsureStableAndWellFormed(t *testing.T) {
	path := filepath.Join(t.TempDir(), ".tmp", "daemon", "token")
	ctx := context.Background()
	first, err := Ensure(ctx, path)
	if err != nil {
		t.Fatalf("Ensure: %v", err)
	}
	if len(first) != 64 {
		t.Errorf("token length = %d, want 64 hex chars", len(first))
	}
	second, err := Ensure(ctx, path)
	if err != nil {
		t.Fatalf("Ensure again: %v", err)
	}
	if first != second {
		t.Errorf("token changed across calls")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(string(data)) != first {
		t.Errorf("file content mismatch")
	}
}

func TestEnsureConcurrentSingleToken(t *testing.T) {
	path := filepath.Join(t.TempDir(), "token")
	tokens := make([]string, 8)
	errs := make([]error, 8)
	done := make(chan struct{})
	for i := range tokens {
		go func(i int) {
			tokens[i], errs[i] = Ensure(context.Background(), path)
			done <- struct{}{}
		}(i)
	}
	for range tokens {
		<-done
	}
	for i := range errs {
		if errs[i] != nil {
			t.Fatalf("goroutine %d: %v", i, errs[i])
		}
		if tokens[i] != tokens[0] {
			t.Errorf("goroutine %d token differs", i)
		}
	}
}

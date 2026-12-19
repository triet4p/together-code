package identity

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func TestEnsureIsStableAcrossCalls(t *testing.T) {
	dir := filepath.Join(t.TempDir(), ".tmp", "daemon")
	ctx := context.Background()
	first, err := Ensure(ctx, dir)
	if err != nil {
		t.Fatalf("Ensure: %v", err)
	}
	if !Valid(first) {
		t.Fatalf("id %q is not a valid identifier", first)
	}
	second, err := Ensure(ctx, dir)
	if err != nil {
		t.Fatalf("Ensure again: %v", err)
	}
	if first != second {
		t.Errorf("id changed across calls: %q vs %q", first, second)
	}
	data, err := os.ReadFile(FilePath(dir))
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != first+"\n" {
		t.Errorf("file content = %q, want id plus newline", data)
	}
}

func TestEnsureConcurrentInitSingleID(t *testing.T) {
	dir := filepath.Join(t.TempDir(), ".tmp", "daemon")
	const n = 16
	ids := make([]string, n)
	errs := make([]error, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			ids[i], errs[i] = Ensure(context.Background(), dir)
		}(i)
	}
	wg.Wait()
	for i := range errs {
		if errs[i] != nil {
			t.Fatalf("goroutine %d: %v", i, errs[i])
		}
		if ids[i] != ids[0] {
			t.Errorf("goroutine %d got %q, want single id %q", i, ids[i], ids[0])
		}
	}
	data, err := os.ReadFile(FilePath(dir))
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != ids[0]+"\n" {
		t.Errorf("file content = %q, want %q", data, ids[0])
	}
	// No temporary files left behind.
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if e.Name() != fileName {
			t.Errorf("leftover file %q in state dir", e.Name())
		}
	}
}

func TestEnsureCorruptFileErrorsAndPreserves(t *testing.T) {
	dir := filepath.Join(t.TempDir(), ".tmp", "daemon")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := FilePath(dir)
	garbage := "not-an-identifier\n"
	if err := os.WriteFile(path, []byte(garbage), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := Ensure(context.Background(), dir)
	if !errors.Is(err, ErrCorrupt) {
		t.Fatalf("want ErrCorrupt, got %v", err)
	}
	data, rerr := os.ReadFile(path)
	if rerr != nil {
		t.Fatal(rerr)
	}
	if string(data) != garbage {
		t.Errorf("corrupt file was rewritten: %q", data)
	}
}

func TestValidRejectsMalformed(t *testing.T) {
	for _, s := range []string{"", "abc", "zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz", "12345678_1234_1234_1234_123456789012"} {
		if Valid(s) {
			t.Errorf("Valid(%q) = true, want false", s)
		}
	}
}

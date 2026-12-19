package instance

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestConcurrentAcquireExactlyOneOwner(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "instance.lock")
	const n = 8
	locks := make([]*Lock, n)
	errs := make([]error, n)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := range n {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			locks[i], errs[i] = Acquire(context.Background(), dir, Options{
				WorkspaceID:  "ws-test",
				ListenAddr:   "127.0.0.1:0",
				WaitTimeout:  2 * time.Second,
				PollInterval: 20 * time.Millisecond,
			})
		}(i)
	}
	close(start)
	wg.Wait()
	owners := 0
	var winner *Lock
	for i := range errs {
		if errs[i] == nil {
			owners++
			winner = locks[i]
		} else if !errors.Is(errs[i], ErrAlreadyRunning) {
			t.Errorf("goroutine %d unexpected error: %v", i, errs[i])
		}
	}
	if owners != 1 {
		t.Fatalf("owners = %d, want exactly 1 (errs=%v)", owners, errs)
	}
	// Owner metadata recorded and matches the winner.
	owner, err := readOwner(dir)
	if err != nil {
		t.Fatal(err)
	}
	if owner.PID != os.Getpid() || owner.WorkspaceID != "ws-test" || owner.Token != winner.Token() {
		t.Errorf("owner metadata = %+v, winner token %q", owner, winner.Token())
	}
	if owner.StartedAt == "" || owner.ListenAddr == "" {
		t.Errorf("owner metadata incomplete: %+v", owner)
	}
	if err := winner.Release(context.Background()); err != nil {
		t.Fatalf("release: %v", err)
	}
	if _, err := os.Stat(dir); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("lock dir remains after release: %v", err)
	}
}

func TestLiveLockIsNeverStolen(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "instance.lock")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	// Even an old lock whose pid is alive and health answers is live.
	old := time.Now().Add(-time.Hour).UTC().Format(time.RFC3339)
	writeOwner(t, dir, Owner{PID: 424242, WorkspaceID: "ws-live", ListenAddr: "127.0.0.1:19099", StartedAt: old, Token: "livetoken"})
	_, err := Acquire(context.Background(), dir, Options{
		WorkspaceID:  "ws-live",
		PIDAlive:     func(int) bool { return true },
		ProbeHealth:  func(context.Context, Owner) bool { return true },
		WaitTimeout:  time.Second,
		PollInterval: 20 * time.Millisecond,
	})
	if !errors.Is(err, ErrAlreadyRunning) {
		t.Fatalf("want ErrAlreadyRunning, got %v", err)
	}
	owner, rerr := readOwner(dir)
	if rerr != nil || owner.Token != "livetoken" {
		t.Errorf("live lock was disturbed: %+v err=%v", owner, rerr)
	}
}

func TestStaleLockIsBrokenAndReclaimed(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "instance.lock")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-time.Hour).UTC().Format(time.RFC3339)
	writeOwner(t, dir, Owner{PID: 424242, WorkspaceID: "ws-stale", ListenAddr: "127.0.0.1:19098", StartedAt: old, Token: "staletoken"})
	lock, err := Acquire(context.Background(), dir, Options{
		WorkspaceID: "ws-stale",
		PIDAlive:    func(int) bool { return false },
		ProbeHealth: func(context.Context, Owner) bool { return false },
		StaleAfter:  30 * time.Second,
	})
	if err != nil {
		t.Fatalf("Acquire stale: %v", err)
	}
	if lock.Token() == "staletoken" || lock.Token() == "" {
		t.Errorf("token = %q, want fresh non-stale token", lock.Token())
	}
	owner, _ := readOwner(dir)
	if owner.Token != lock.Token() {
		t.Errorf("persisted token %q != lock token %q", owner.Token, lock.Token())
	}
	if err := lock.Release(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestFreshUnreachableLockIsNotStolenImmediately(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "instance.lock")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	fresh := time.Now().UTC().Format(time.RFC3339)
	writeOwner(t, dir, Owner{PID: 424242, WorkspaceID: "ws-fresh", ListenAddr: "127.0.0.1:19097", StartedAt: fresh, Token: "freshtoken"})
	_, err := Acquire(context.Background(), dir, Options{
		WorkspaceID:  "ws-fresh",
		PIDAlive:     func(int) bool { return false },
		ProbeHealth:  func(context.Context, Owner) bool { return false },
		StaleAfter:   time.Hour,
		WaitTimeout:  300 * time.Millisecond,
		PollInterval: 20 * time.Millisecond,
	})
	if !errors.Is(err, ErrAlreadyRunning) {
		t.Fatalf("want ErrAlreadyRunning for fresh lock, got %v", err)
	}
	owner, _ := readOwner(dir)
	if owner.Token != "freshtoken" {
		t.Errorf("fresh lock stolen: %+v", owner)
	}
}

func TestReleaseRefusesForeignToken(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "instance.lock")
	lock, err := Acquire(context.Background(), dir, Options{WorkspaceID: "ws-own"})
	if err != nil {
		t.Fatal(err)
	}
	// Simulate a new owner replacing the lock contents.
	writeOwner(t, dir, Owner{PID: 777, WorkspaceID: "ws-own", ListenAddr: "127.0.0.1:18765", StartedAt: time.Now().UTC().Format(time.RFC3339), Token: "foreigntoken"})
	if err := lock.Release(context.Background()); err == nil {
		t.Fatal("want refusal releasing foreign lock")
	}
	if _, err := os.Stat(dir); err != nil {
		t.Errorf("foreign lock dir removed: %v", err)
	}
	owner, _ := readOwner(dir)
	if owner.Token != "foreigntoken" {
		t.Errorf("foreign owner disturbed: %+v", owner)
	}
}

func writeOwner(t *testing.T, dir string, owner Owner) {
	t.Helper()
	data, err := json.Marshal(owner)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ownerFileName), data, 0o600); err != nil {
		t.Fatal(err)
	}
}

package instance

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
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

func TestConfirmedDeadOwnerLockReclaimedWithoutStaleWait(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "instance.lock")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	dead := deadPID(t)
	if pidStateDefault(dead) != pidDead {
		t.Fatalf("precondition: pid %d is not confirmed dead by the platform check", dead)
	}
	// Beyond the dead-owner grace, well inside the stale horizon.
	started := time.Now().Add(-10 * time.Second).UTC().Format(time.RFC3339)
	writeOwner(t, dir, Owner{PID: dead, WorkspaceID: "ws-dead", ListenAddr: "127.0.0.1:0", StartedAt: started, Token: "deadtoken"})
	start := time.Now()
	lock, err := Acquire(context.Background(), dir, Options{
		WorkspaceID: "ws-dead",
		ProbeHealth: func(context.Context, Owner) bool { return false },
		WaitTimeout: 10 * time.Second,
	})
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("Acquire dead-owner lock: %v", err)
	}
	if elapsed > 5*time.Second {
		t.Errorf("claim took %v, want it settled well inside the stale horizon", elapsed)
	}
	if lock.Token() == "deadtoken" || lock.Token() == "" {
		t.Errorf("token = %q, want fresh non-dead-owner token", lock.Token())
	}
	owner, _ := readOwner(dir)
	if owner.Token != lock.Token() || owner.PID != os.Getpid() {
		t.Errorf("persisted owner = %+v, lock token %q", owner, lock.Token())
	}
	if err := lock.Release(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestLiveSelfPIDLockRefused(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "instance.lock")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	fresh := time.Now().UTC().Format(time.RFC3339)
	writeOwner(t, dir, Owner{PID: os.Getpid(), WorkspaceID: "ws-self", ListenAddr: "127.0.0.1:0", StartedAt: fresh, Token: "selftoken"})
	_, err := Acquire(context.Background(), dir, Options{
		WorkspaceID:  "ws-self",
		ProbeHealth:  func(context.Context, Owner) bool { return false },
		WaitTimeout:  time.Second,
		PollInterval: 20 * time.Millisecond,
	})
	if !errors.Is(err, ErrAlreadyRunning) {
		t.Fatalf("want ErrAlreadyRunning for live self pid, got %v", err)
	}
	owner, rerr := readOwner(dir)
	if rerr != nil || owner.Token != "selftoken" {
		t.Errorf("live self-pid lock was disturbed: %+v err=%v", owner, rerr)
	}
}

func TestConfirmedDeadLockWithinGraceNotStolen(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "instance.lock")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	started := time.Now().Add(-10 * time.Second).UTC().Format(time.RFC3339)
	writeOwner(t, dir, Owner{PID: 424242, WorkspaceID: "ws-grace", ListenAddr: "127.0.0.1:0", StartedAt: started, Token: "gracetoken"})
	_, err := Acquire(context.Background(), dir, Options{
		WorkspaceID:      "ws-grace",
		ProbeHealth:      func(context.Context, Owner) bool { return false },
		PIDConfirmedDead: func(int) bool { return true },
		DeadOwnerGrace:   time.Hour,
		WaitTimeout:      250 * time.Millisecond,
		PollInterval:     20 * time.Millisecond,
	})
	if !errors.Is(err, ErrAlreadyRunning) {
		t.Fatalf("want ErrAlreadyRunning inside dead-owner grace, got %v", err)
	}
	owner, _ := readOwner(dir)
	if owner.Token != "gracetoken" {
		t.Errorf("lock inside grace was stolen: %+v", owner)
	}
}

func TestHealthAnsweringOwnerNeverBrokenEvenWhenPIDDead(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "instance.lock")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-time.Hour).UTC().Format(time.RFC3339)
	writeOwner(t, dir, Owner{PID: 424242, WorkspaceID: "ws-healthy", ListenAddr: "127.0.0.1:0", StartedAt: old, Token: "healthytoken"})
	_, err := Acquire(context.Background(), dir, Options{
		WorkspaceID:      "ws-healthy",
		ProbeHealth:      func(context.Context, Owner) bool { return true },
		PIDConfirmedDead: func(int) bool { return true },
		WaitTimeout:      250 * time.Millisecond,
		PollInterval:     20 * time.Millisecond,
	})
	if !errors.Is(err, ErrAlreadyRunning) {
		t.Fatalf("want ErrAlreadyRunning for health-answering owner, got %v", err)
	}
	owner, _ := readOwner(dir)
	if owner.Token != "healthytoken" {
		t.Errorf("health-answering lock was stolen: %+v", owner)
	}
}

func TestInconclusivePIDLockNotStolenBeforeHorizon(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "instance.lock")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	// Beyond the dead-owner grace but inside the stale horizon: an
	// inconclusive pid check must not break the lock early.
	started := time.Now().Add(-10 * time.Second).UTC().Format(time.RFC3339)
	writeOwner(t, dir, Owner{PID: 424242, WorkspaceID: "ws-unknown", ListenAddr: "127.0.0.1:0", StartedAt: started, Token: "unknowntoken"})
	_, err := Acquire(context.Background(), dir, Options{
		WorkspaceID:      "ws-unknown",
		ProbeHealth:      func(context.Context, Owner) bool { return false },
		PIDAlive:         func(int) bool { return false },
		PIDConfirmedDead: func(int) bool { return false },
		WaitTimeout:      250 * time.Millisecond,
		PollInterval:     20 * time.Millisecond,
	})
	if !errors.Is(err, ErrAlreadyRunning) {
		t.Fatalf("want ErrAlreadyRunning for inconclusive pid before horizon, got %v", err)
	}
	owner, _ := readOwner(dir)
	if owner.Token != "unknowntoken" {
		t.Errorf("inconclusive-pid lock was stolen early: %+v", owner)
	}
}

func TestInconclusivePIDLockBrokenAfterHorizon(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "instance.lock")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-time.Hour).UTC().Format(time.RFC3339)
	writeOwner(t, dir, Owner{PID: 424242, WorkspaceID: "ws-unknown-stale", ListenAddr: "127.0.0.1:0", StartedAt: old, Token: "unknownstaletoken"})
	lock, err := Acquire(context.Background(), dir, Options{
		WorkspaceID:      "ws-unknown-stale",
		ProbeHealth:      func(context.Context, Owner) bool { return false },
		PIDAlive:         func(int) bool { return false },
		PIDConfirmedDead: func(int) bool { return false },
	})
	if err != nil {
		t.Fatalf("Acquire inconclusive-pid lock past horizon: %v", err)
	}
	if lock.Token() == "unknownstaletoken" || lock.Token() == "" {
		t.Errorf("token = %q, want fresh token", lock.Token())
	}
	if err := lock.Release(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestPIDAlivePastHorizonHealthDeadNotStolen(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "instance.lock")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-time.Hour).UTC().Format(time.RFC3339)
	writeOwner(t, dir, Owner{PID: 424242, WorkspaceID: "ws-alive-dead", ListenAddr: "127.0.0.1:0", StartedAt: old, Token: "alivetoken"})
	_, err := Acquire(context.Background(), dir, Options{
		WorkspaceID:  "ws-alive-dead",
		ProbeHealth:  func(context.Context, Owner) bool { return false },
		PIDAlive:     func(int) bool { return true },
		WaitTimeout:  250 * time.Millisecond,
		PollInterval: 20 * time.Millisecond,
	})
	if !errors.Is(err, ErrAlreadyRunning) {
		t.Fatalf("want ErrAlreadyRunning for pid-alive health-dead owner, got %v", err)
	}
	owner, _ := readOwner(dir)
	if owner.Token != "alivetoken" {
		t.Errorf("pid-alive lock was stolen past horizon: %+v", owner)
	}
}

func TestCorruptLockFreshIsRefused(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "instance.lock")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	corrupt := []byte("{not-json")
	ownerPath := filepath.Join(dir, ownerFileName)
	if err := os.WriteFile(ownerPath, corrupt, 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := Acquire(context.Background(), dir, Options{
		WorkspaceID:  "ws-corrupt",
		ProbeHealth:  func(context.Context, Owner) bool { return false },
		WaitTimeout:  250 * time.Millisecond,
		PollInterval: 20 * time.Millisecond,
	})
	if !errors.Is(err, ErrAlreadyRunning) {
		t.Fatalf("want ErrAlreadyRunning for fresh corrupt lock, got %v", err)
	}
	data, rerr := os.ReadFile(ownerPath)
	if rerr != nil || string(data) != string(corrupt) {
		t.Errorf("corrupt lock was disturbed: %q err=%v", data, rerr)
	}
}

func TestCorruptLockAgedIsBroken(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "instance.lock")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ownerFileName), []byte("{not-json"), 0o600); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-time.Hour)
	if err := os.Chtimes(dir, old, old); err != nil {
		t.Fatal(err)
	}
	lock, err := Acquire(context.Background(), dir, Options{
		WorkspaceID: "ws-corrupt-aged",
		ProbeHealth: func(context.Context, Owner) bool { return false },
	})
	if err != nil {
		t.Fatalf("Acquire aged corrupt lock: %v", err)
	}
	if lock.Token() == "" {
		t.Error("token is empty after reclaiming aged corrupt lock")
	}
	if err := lock.Release(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestMetadataLessAgedLockIsBroken(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "instance.lock")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-time.Hour)
	if err := os.Chtimes(dir, old, old); err != nil {
		t.Fatal(err)
	}
	lock, err := Acquire(context.Background(), dir, Options{WorkspaceID: "ws-empty-aged"})
	if err != nil {
		t.Fatalf("Acquire aged metadata-less lock: %v", err)
	}
	if err := lock.Release(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestConcurrentClaimantsOnDeadOwnerLockExactlyOneWins(t *testing.T) {
	// Many rounds of simultaneous breakers against fresh dead-owner
	// locks: contenders race to break the dead lock and claim it in
	// the same window, which is where a non-atomic break can delete
	// a just-claimed directory mid-claim. Every round must yield
	// exactly one owner and no spurious (non-ErrAlreadyRunning)
	// errors.
	for round := range 10 {
		dir := filepath.Join(t.TempDir(), "instance.lock")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		dead := deadPID(t)
		if pidStateDefault(dead) != pidDead {
			t.Fatalf("round %d precondition: pid %d is not confirmed dead by the platform check", round, dead)
		}
		started := time.Now().Add(-10 * time.Second).UTC().Format(time.RFC3339)
		writeOwner(t, dir, Owner{PID: dead, WorkspaceID: "ws-race", ListenAddr: "127.0.0.1:0", StartedAt: started, Token: "deadtoken"})
		const n = 16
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
					WorkspaceID:  "ws-race",
					ProbeHealth:  func(context.Context, Owner) bool { return false },
					WaitTimeout:  3 * time.Second,
					PollInterval: 10 * time.Millisecond,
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
				t.Errorf("round %d goroutine %d unexpected error: %v", round, i, errs[i])
			}
		}
		if owners != 1 {
			t.Fatalf("round %d owners = %d, want exactly 1 (errs=%v)", round, owners, errs)
		}
		owner, err := readOwner(dir)
		if err != nil {
			t.Fatal(err)
		}
		if owner.Token != winner.Token() || owner.Token == "deadtoken" {
			t.Errorf("round %d persisted owner %+v, winner token %q", round, owner, winner.Token())
		}
		if err := winner.Release(context.Background()); err != nil {
			t.Fatalf("round %d release: %v", round, err)
		}
	}
}

func TestDeadPIDHelperProcess(t *testing.T) {
	if os.Getenv("TC_INSTANCE_DEAD_HELPER") != "1" {
		return
	}
	os.Exit(0)
}

// deadPID spawns a short-lived helper process, reaps it, and returns
// its pid. Callers assert the platform check confirms that pid dead
// before relying on it, so a pid the platform has already reused
// fails the test's precondition instead of flaking the assertion.
func deadPID(t *testing.T) int {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=TestDeadPIDHelperProcess")
	cmd.Env = append(os.Environ(), "TC_INSTANCE_DEAD_HELPER=1")
	if err := cmd.Run(); err != nil {
		t.Fatalf("spawn dead-pid helper: %v", err)
	}
	if cmd.Process == nil {
		t.Fatal("dead-pid helper has no process")
	}
	return cmd.Process.Pid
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

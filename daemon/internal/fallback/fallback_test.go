package fallback

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"togethercode/daemon/internal/clock"
	"togethercode/daemon/internal/delivery"
	"togethercode/daemon/internal/proxy"
	"togethercode/daemon/internal/realtime"
)

func TestPollReconcilesMissedRowsAndWakesWaiter(t *testing.T) {
	fk := clock.NewFake(time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC))
	h := newHarness(t, fk, nil)
	svc := h.newProxyService(t)
	h.mock.addRow("inbox", inboxRow(42, "pending", "phone-7", ts1, ts1))
	h.mock.addRow("events", eventRow(9, "evt-9", "task.updated", ts1, ts1))
	h.mock.addRow("questions", questionRow(7, "pending", nil, ts1, ts1))
	h.mock.addRow("agents", agentRow(3, ts1, ts1))
	h.mock.addRow("tasks", taskRow(5, ts1, ts2))

	p := h.newPoller(t, func(c *Config) { c.Notifier = svc })

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	waitResult := make(chan proxy.WaitQuestionResult, 1)
	waitErr := make(chan error, 1)
	go func() {
		res, err := svc.WaitQuestion(ctx, 7, proxy.WaitQuestionInput{WorkspaceID: "ws-1"})
		if err != nil {
			waitErr <- err
			return
		}
		waitResult <- res
	}()
	// The waiter reads the pending row first; only then does the
	// answer land and a poll pass wake it.
	waitFor(t, "waiter initial read", func() bool { return h.mock.count("questions") >= 1 })
	h.mock.updateRow("questions", 7, func(row map[string]any) {
		row["status"] = "answered"
		row["answer"] = "forty-two"
		row["answered_at"] = ts2
		row["updated_at"] = ts2
	})

	if err := p.PollOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	select {
	case res := <-waitResult:
		if res.Status != proxy.QuestionStatusAnswered || res.Question.Answer == nil || *res.Question.Answer != "forty-two" {
			t.Fatalf("waiter resolved with %+v, want answered forty-two from fresh read", res)
		}
	case err := <-waitErr:
		t.Fatalf("waiter error: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("waiter did not resolve after poll")
	}

	m := h.queue.Metrics()
	if m.Enqueued != 5 || m.Total != 5 {
		t.Fatalf("queue metrics = %+v, want 5 enqueued items", m)
	}
	first, ok := h.queue.Next()
	if !ok || first.EventID != "inbox:42" {
		t.Fatalf("first delivery = %+v ok=%v, want inbox:42", first, ok)
	}
	if _, ok := h.queue.Get("evt-9"); !ok {
		t.Fatal("events row evt-9 not enqueued")
	}
	st := p.Stats()
	if st.RowsEnqueued != 5 || st.RowsFetched != 5 {
		t.Fatalf("poller stats = %+v, want 5 fetched/enqueued", st)
	}
	for _, table := range DefaultTables {
		cur, ok := p.Cursor(table)
		if !ok || cur.ID == 0 {
			t.Fatalf("cursor for %s = %+v ok=%v, want advanced", table, cur, ok)
		}
	}
	hc := p.HealthComponents()
	if !strings.Contains(hc["fallback"], "mode=active") {
		t.Fatalf("health fallback = %q, want active mode while down", hc["fallback"])
	}
	if !strings.Contains(hc["fallback_cursors"], "inbox:") {
		t.Fatalf("health cursors = %q, want inbox cursor", hc["fallback_cursors"])
	}
}

func TestRealtimeDeliveredRowsAreDedupedByPoll(t *testing.T) {
	fk := clock.NewFake(time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC))
	h := newHarness(t, fk, nil)
	h.mock.addRow("inbox", inboxRow(42, "pending", "phone-7", ts1, ts1))
	h.mock.addRow("tasks", taskRow(5, ts1, ts2))

	// Realtime delivers both rows first.
	if _, inserted, err := h.queue.EnqueueChange(realtime.ChangeEvent{
		Type: "INSERT", Table: "inbox", Record: inboxRow(42, "pending", "phone-7", ts1, ts1),
		RecordID: "42", WorkspaceID: "ws-1", HasWorkspaceID: true,
	}); err != nil || !inserted {
		t.Fatalf("realtime inbox enqueue inserted=%v err=%v", inserted, err)
	}
	if _, inserted, err := h.queue.EnqueueChange(realtime.ChangeEvent{
		Type: "UPDATE", Table: "tasks", Record: taskRow(5, ts1, ts2),
		RecordID: "5", WorkspaceID: "ws-1", HasWorkspaceID: true,
	}); err != nil || !inserted {
		t.Fatalf("realtime tasks enqueue inserted=%v err=%v", inserted, err)
	}

	if err := h.poller.PollOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	m := h.queue.Metrics()
	if m.Enqueued != 2 || m.Total != 2 || m.Duplicates != 2 {
		t.Fatalf("queue metrics = %+v, want 2 enqueued / 2 total / 2 duplicates", m)
	}
	if m.Dedup.Size != 2 {
		t.Fatalf("dedup size = %d, want 2 shared keys", m.Dedup.Size)
	}
	st := h.poller.Stats()
	if st.RowsEnqueued != 0 || st.RowsDeduped != 2 {
		t.Fatalf("poller stats enqueued/deduped = %d/%d, want 0/2", st.RowsEnqueued, st.RowsDeduped)
	}
}

func TestCursorAdvancesOnlyAfterSuccessfulBatch(t *testing.T) {
	t.Run("fetch failure leaves cursor unchanged", func(t *testing.T) {
		fk := clock.NewFake(time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC))
		h := newHarness(t, fk, nil)
		h.state.Store(realtime.StateHealthy)
		h.mock.addRow("inbox", inboxRow(1, "pending", "k1", ts1, ts1))
		h.mock.setFail("inbox", true)
		if err := h.poller.PollOnce(context.Background()); err == nil {
			t.Fatal("pass succeeded against a failing table")
		}
		if _, ok := h.poller.Cursor("inbox"); ok {
			t.Fatal("cursor advanced after failed fetch")
		}
		st := h.poller.Stats()
		if st.Failures != 1 || st.TotalFailures != 1 || st.LastSuccessAt.IsZero() == false {
			t.Fatalf("stats after failure = %+v, want failures=1 no success", st)
		}
		h.mock.setFail("inbox", false)
		if err := h.poller.PollOnce(context.Background()); err != nil {
			t.Fatal(err)
		}
		cur, ok := h.poller.Cursor("inbox")
		if !ok || cur.ID != 1 {
			t.Fatalf("cursor after recovery = %+v ok=%v, want id 1", cur, ok)
		}
		if got := h.queue.Metrics().Enqueued; got != 1 {
			t.Fatalf("enqueued = %d, want 1", got)
		}
	})

	t.Run("mid-batch error leaves cursor unchanged and retry dedups", func(t *testing.T) {
		fk := clock.NewFake(time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC))
		h := newHarness(t, fk, nil)
		h.mock.addRow("inbox", inboxRow(1, "pending", "k1", ts1, ts1))
		bad := inboxRow(2, "pending", "k2", ts2, ts2)
		delete(bad, "updated_at")
		h.mock.addRow("inbox", bad)
		if err := h.poller.PollOnce(context.Background()); err == nil {
			t.Fatal("pass succeeded with a malformed row mid-batch")
		}
		if _, ok := h.poller.Cursor("inbox"); ok {
			t.Fatal("cursor advanced despite mid-batch error")
		}
		if got := h.queue.Metrics().Enqueued; got != 1 {
			t.Fatalf("enqueued before fix = %d, want first row only", got)
		}
		h.mock.updateRow("inbox", 2, func(row map[string]any) { row["updated_at"] = ts2 })
		if err := h.poller.PollOnce(context.Background()); err != nil {
			t.Fatal(err)
		}
		m := h.queue.Metrics()
		if m.Enqueued != 2 || m.Duplicates != 1 {
			t.Fatalf("metrics after retry = %+v, want first row deduped, second enqueued", m)
		}
		cur, ok := h.poller.Cursor("inbox")
		if !ok || cur.ID != 2 {
			t.Fatalf("cursor after retry = %+v ok=%v, want id 2", cur, ok)
		}
	})
}

func TestRestartResumesFromPersistedCursor(t *testing.T) {
	fk := clock.NewFake(time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC))
	h := newHarness(t, fk, nil)
	h.mock.addRow("inbox", inboxRow(1, "pending", "k1", ts1, ts1))
	if err := h.poller.PollOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	cursorPath := h.poller.cursorPath
	if _, err := os.Stat(cursorPath); err != nil {
		t.Fatalf("cursor file not persisted: %v", err)
	}

	// Restart: a new poller with a fresh queue resumes from the file.
	h.mock.addRow("inbox", inboxRow(2, "pending", "k2", ts2, ts2))
	q2, err := delivery.New(delivery.Config{Clock: fk})
	if err != nil {
		t.Fatal(err)
	}
	p2, err := New(Config{
		Fetcher: h.client, Queue: q2, WorkspaceID: "ws-1",
		CursorPath: cursorPath, Clock: fk,
		StateFunc: func() string { return realtime.StateHealthy },
	})
	if err != nil {
		t.Fatal(err)
	}
	cur, ok := p2.Cursor("inbox")
	if !ok || cur.ID != 1 {
		t.Fatalf("resumed cursor = %+v ok=%v, want id 1 loaded", cur, ok)
	}
	h.mock.clearRequests()
	if err := p2.PollOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	m := q2.Metrics()
	if m.Enqueued != 1 {
		t.Fatalf("post-restart enqueued = %d, want only the new row", m.Enqueued)
	}
	if _, ok := q2.Get("inbox:2"); !ok {
		t.Fatal("new row inbox:2 missing after restart resume")
	}
	if _, ok := q2.Get("inbox:1"); ok {
		t.Fatal("old row inbox:1 replayed after restart")
	}
	reqs := h.mock.snapshot()
	if len(reqs) == 0 || !strings.Contains(reqs[0].query, "id.gt.1") {
		t.Fatalf("first post-restart query = %+v, want cursor id.gt.1", reqs)
	}
}

func TestNonPendingInboxRowsSkippedButCursorAdvances(t *testing.T) {
	fk := clock.NewFake(time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC))
	h := newHarness(t, fk, nil)
	h.mock.addRow("inbox", inboxRow(1, "acked", "k1", ts1, ts1))
	h.mock.addRow("inbox", inboxRow(2, "delivered", "k2", ts1, ts2))
	h.mock.addRow("inbox", inboxRow(3, "pending", "k3", ts2, ts3))
	if err := h.poller.PollOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := h.queue.Metrics().Enqueued; got != 1 {
		t.Fatalf("enqueued = %d, want only the pending row", got)
	}
	if _, ok := h.queue.Get("inbox:3"); !ok {
		t.Fatal("pending row inbox:3 not enqueued")
	}
	st := h.poller.Stats()
	if st.RowsSkipped != 2 {
		t.Fatalf("skipped = %d, want 2 non-pending rows", st.RowsSkipped)
	}
	cur, ok := h.poller.Cursor("inbox")
	if !ok || cur.ID != 3 {
		t.Fatalf("cursor = %+v ok=%v, want id 3 (skipped rows still advance)", cur, ok)
	}
}

func TestBackoffDelaysGrowWithJitterAndCap(t *testing.T) {
	fk := clock.NewFake(time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC))
	h := newHarness(t, fk, func(c *Config) {
		c.SparseInterval = 20 * time.Second
		c.ActiveInterval = 5 * time.Second
		c.BackoffMax = 30 * time.Second
	})
	h.mock.setFail("inbox", true)
	// Equal jitter with RandFloat 0.5: half the capped exponential
	// delay plus half again. Base is the active interval.
	want := []time.Duration{
		3750 * time.Millisecond,
		7500 * time.Millisecond,
		15 * time.Second,
		22500 * time.Millisecond,
		22500 * time.Millisecond, // capped exponential, still jittered
	}
	var prev time.Duration
	for i, w := range want {
		if err := h.poller.PollOnce(context.Background()); err == nil {
			t.Fatalf("pass %d succeeded against failing mock", i)
		}
		got := h.poller.nextDelay()
		if got != w {
			t.Fatalf("delay after %d failures = %s, want %s", i+1, got, w)
		}
		if got < prev {
			t.Fatalf("delays not monotonic: %s after %s", got, prev)
		}
		if got > 30*time.Second {
			t.Fatalf("delay %s exceeds backoff cap", got)
		}
		prev = got
	}
	// Reducing jitter must not exceed the uncapped exponential share:
	// with RandFloat 0 the delay is exactly half the exponential.
	h.poller.randFloat = func() float64 { return 0 }
	if err := h.poller.PollOnce(context.Background()); err == nil {
		t.Fatal("pass succeeded against failing mock")
	}
	if got := h.poller.nextDelay(); got != 15*time.Second {
		t.Fatalf("zero-jitter capped delay = %s, want 15s (half of 30s cap)", got)
	}

	h.mock.setFail("inbox", false)
	h.state.Store(realtime.StateHealthy)
	if err := h.poller.PollOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := h.poller.nextDelay(); got != 20*time.Second {
		t.Fatalf("healthy success delay = %s, want sparse 20s", got)
	}
	h.state.Store(realtime.StateDegraded)
	if err := h.poller.PollOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := h.poller.nextDelay(); got != 5*time.Second {
		t.Fatalf("degraded success delay = %s, want active 5s", got)
	}
}

func TestRunCadenceSwitchesSparseActiveSparse(t *testing.T) {
	fk := clock.NewFake(time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC))
	h := newHarness(t, fk, func(c *Config) {
		c.SparseInterval = 20 * time.Second
		c.ActiveInterval = 5 * time.Second
	})
	h.state.Store(realtime.StateHealthy)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- h.poller.Run(ctx) }()

	waitFor(t, "first pass", func() bool { return h.mock.count("inbox") >= 1 })
	waitFor(t, "timer armed", func() bool { return fk.Waiters() >= 1 })
	fk.Advance(19 * time.Second)
	if got := h.mock.count("inbox"); got != 1 {
		t.Fatalf("passes before sparse interval = %d, want 1", got)
	}
	fk.Advance(1 * time.Second)
	waitFor(t, "second pass at sparse cadence", func() bool { return h.mock.count("inbox") >= 2 })
	waitFor(t, "timer re-armed", func() bool { return fk.Waiters() >= 1 })

	h.state.Store(realtime.StateDown)
	fk.Advance(20 * time.Second)
	waitFor(t, "pass after state flip", func() bool { return h.mock.count("inbox") >= 3 })
	waitFor(t, "active timer armed", func() bool { return fk.Waiters() >= 1 })
	fk.Advance(5 * time.Second)
	waitFor(t, "active pass", func() bool { return h.mock.count("inbox") >= 4 })
	waitFor(t, "active timer re-armed", func() bool { return fk.Waiters() >= 1 })
	fk.Advance(5 * time.Second)
	waitFor(t, "second active pass", func() bool { return h.mock.count("inbox") >= 5 })
	if mode := h.poller.Stats().Mode; mode != ModeActive {
		t.Fatalf("mode while down = %q, want active", mode)
	}

	h.state.Store(realtime.StateHealthy)
	waitFor(t, "active timer armed before recovery", func() bool { return fk.Waiters() >= 1 })
	fk.Advance(5 * time.Second)
	waitFor(t, "pass after recovery", func() bool { return h.mock.count("inbox") >= 6 })
	waitFor(t, "sparse timer armed", func() bool { return fk.Waiters() >= 1 })
	fk.Advance(19 * time.Second)
	if got := h.mock.count("inbox"); got != 6 {
		t.Fatalf("passes before sparse interval after recovery = %d, want 6", got)
	}
	fk.Advance(1 * time.Second)
	waitFor(t, "sparse pass after recovery", func() bool { return h.mock.count("inbox") >= 7 })
	if mode := h.poller.Stats().Mode; mode != ModeSparse {
		t.Fatalf("mode after recovery = %q, want sparse", mode)
	}
	cancel()
	if err := <-done; err == nil {
		t.Fatal("Run returned nil on cancel")
	}
}

func TestReconcileSignalAndTriggerFireImmediatePass(t *testing.T) {
	fk := clock.NewFake(time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC))
	reconcile := make(chan struct{}, 1)
	h := newHarness(t, fk, func(c *Config) { c.Reconcile = reconcile })
	h.state.Store(realtime.StateHealthy)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- h.poller.Run(ctx) }()

	waitFor(t, "first pass", func() bool { return h.mock.count("inbox") >= 1 })
	waitFor(t, "timer armed", func() bool { return fk.Waiters() >= 1 })
	start := fk.Now()

	h.mock.addRow("inbox", inboxRow(1, "pending", "k1", ts1, ts1))
	reconcile <- struct{}{}
	waitFor(t, "reconcile-triggered pass enqueues", func() bool { return h.queue.Metrics().Enqueued >= 1 })

	h.mock.addRow("inbox", inboxRow(2, "pending", "k2", ts2, ts2))
	h.poller.Trigger()
	waitFor(t, "trigger pass enqueues", func() bool { return h.queue.Metrics().Enqueued >= 2 })

	if !fk.Now().Equal(start) {
		t.Fatalf("fake clock advanced to %s; immediate passes must not wait", fk.Now())
	}
	cancel()
	<-done
}

func TestRunStopsCleanlyWithoutLeak(t *testing.T) {
	fk := clock.NewFake(time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC))
	h := newHarness(t, fk, nil)
	baseline := runtime.NumGoroutine()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- h.poller.Run(ctx) }()
	waitFor(t, "first pass", func() bool { return h.mock.count("inbox") >= 1 })
	waitFor(t, "timer armed", func() bool { return fk.Waiters() >= 1 })
	cancel()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("Run returned nil on cancel")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not stop after cancel")
	}
	waitFor(t, "goroutines settled", func() bool { return runtime.NumGoroutine() <= baseline+2 })
}

func TestCorruptAndForeignCursorFiles(t *testing.T) {
	fk := clock.NewFake(time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC))
	h := newHarness(t, fk, nil)
	dir := t.TempDir()

	corrupt := filepath.Join(dir, "corrupt.json")
	if err := os.WriteFile(corrupt, []byte("not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := New(Config{
		Fetcher: h.client, Queue: h.queue, WorkspaceID: "ws-1",
		CursorPath: corrupt, Clock: fk,
	}); err == nil {
		t.Fatal("corrupt cursor file accepted")
	}

	foreign := filepath.Join(dir, "foreign.json")
	content := `{"workspace_id":"other-ws","tables":{"inbox":{"updated_at":"2026-12-20T10:00:00Z","id":9}}}`
	if err := os.WriteFile(foreign, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	p, err := New(Config{
		Fetcher: h.client, Queue: h.queue, WorkspaceID: "ws-1",
		CursorPath: foreign, Clock: fk,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := p.Cursor("inbox"); ok {
		t.Fatal("foreign workspace cursor applied")
	}
}

func TestNewValidatesCadence(t *testing.T) {
	fk := clock.NewFake(time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC))
	h := newHarness(t, fk, nil)
	base := Config{Fetcher: h.client, Queue: h.queue, WorkspaceID: "ws-1", Clock: fk}
	for name, mutate := range map[string]func(*Config){
		"sparse below range": func(c *Config) { c.SparseInterval = 14 * time.Second },
		"sparse above range": func(c *Config) { c.SparseInterval = 31 * time.Second },
		"active not below sparse": func(c *Config) {
			c.SparseInterval = 20 * time.Second
			c.ActiveInterval = 20 * time.Second
		},
		"active below minimum": func(c *Config) { c.ActiveInterval = 500 * time.Millisecond },
		"missing workspace":    func(c *Config) { c.WorkspaceID = "" },
		"missing fetcher":      func(c *Config) { c.Fetcher = nil },
		"missing queue":        func(c *Config) { c.Queue = nil },
	} {
		cfg := base
		mutate(&cfg)
		if _, err := New(cfg); err == nil {
			t.Errorf("%s: New succeeded, want error", name)
		}
	}
}

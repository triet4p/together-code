package heartbeat

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"togethercode/daemon/internal/clock"
	"togethercode/daemon/internal/postgrest"
)

var errWrite = errors.New("write failed (test)")

type fakeWriter struct {
	mu         sync.Mutex
	workspaces []postgrest.WorkspaceUpsert
	agents     []postgrest.AgentUpsert
	err        error // returned by every call when non-nil
	agentErr   error // returned by agent calls when non-nil (and err nil)
}

func (w *fakeWriter) UpsertWorkspace(_ context.Context, ws postgrest.WorkspaceUpsert) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.workspaces = append(w.workspaces, ws)
	return w.err
}

func (w *fakeWriter) UpsertAgent(_ context.Context, ag postgrest.AgentUpsert) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.agents = append(w.agents, ag)
	if w.err != nil {
		return w.err
	}
	return w.agentErr
}

func (w *fakeWriter) snapshot() ([]postgrest.WorkspaceUpsert, []postgrest.AgentUpsert) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([]postgrest.WorkspaceUpsert(nil), w.workspaces...),
		append([]postgrest.AgentUpsert(nil), w.agents...)
}

func (w *fakeWriter) setErr(err error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.err = err
}

func testScheduler(t *testing.T, w Writer, f *clock.Fake) *Scheduler {
	t.Helper()
	s, err := New(Config{
		Writer:          w,
		WorkspaceID:     "ws-1",
		DisplayName:     "Folder One",
		Agent:           &postgrest.AgentUpsert{AgentID: "main-1", Role: "main", SessionID: "sess-1"},
		Interval:        15 * time.Second,
		MissedThreshold: 3,
		Clock:           f,
	})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func TestBeatWritesWorkspaceThenAgentOnline(t *testing.T) {
	f := clock.NewFake(time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC))
	w := &fakeWriter{}
	s := testScheduler(t, w, f)
	if err := s.Beat(context.Background()); err != nil {
		t.Fatal(err)
	}
	workspaces, agents := w.snapshot()
	if len(workspaces) != 1 || workspaces[0].ID != "ws-1" || workspaces[0].DisplayName != "Folder One" {
		t.Fatalf("workspace writes = %+v", workspaces)
	}
	if len(agents) != 1 {
		t.Fatalf("agent writes = %+v", agents)
	}
	ag := agents[0]
	if ag.WorkspaceID != "ws-1" || ag.AgentID != "main-1" || ag.Role != "main" || ag.SessionID != "sess-1" {
		t.Fatalf("agent row = %+v", ag)
	}
	if ag.Status != postgrest.AgentStatusOnline {
		t.Fatalf("agent status = %q, want online", ag.Status)
	}
	if !ag.LastHeartbeatAt.Equal(f.Now()) {
		t.Fatalf("last_heartbeat_at = %v, want %v", ag.LastHeartbeatAt, f.Now())
	}
	st := s.Stats()
	if st.Beats != 1 || st.ConsecutiveFailures != 0 || st.AgentStatus != postgrest.AgentStatusOnline {
		t.Fatalf("stats = %+v", st)
	}
}

func TestBeatFailureSurfacedCountedAndNeverDone(t *testing.T) {
	f := clock.NewFake(time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC))
	w := &fakeWriter{err: errWrite}
	s := testScheduler(t, w, f)
	err := s.Beat(context.Background())
	if !errors.Is(err, errWrite) {
		t.Fatalf("Beat err = %v, want wrapped writer error", err)
	}
	st := s.Stats()
	if st.Failures != 1 || st.ConsecutiveFailures != 1 || st.Beats != 0 {
		t.Fatalf("stats after failure = %+v", st)
	}
	// Recovery clears the consecutive counter.
	w.setErr(nil)
	if err := s.Beat(context.Background()); err != nil {
		t.Fatal(err)
	}
	if st := s.Stats(); st.ConsecutiveFailures != 0 || st.Beats != 1 {
		t.Fatalf("stats after recovery = %+v", st)
	}
}

func TestMissedThresholdMarksAgentStale(t *testing.T) {
	f := clock.NewFake(time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC))
	w := &fakeWriter{err: errWrite}
	s := testScheduler(t, w, f)
	for i := 0; i < 2; i++ {
		_ = s.Beat(context.Background())
	}
	if st := s.Stats(); st.AgentStatus == postgrest.AgentStatusStale {
		t.Fatal("agent marked stale before threshold")
	}
	_ = s.Beat(context.Background()) // third consecutive failure
	if st := s.Stats(); st.AgentStatus != postgrest.AgentStatusStale {
		t.Fatalf("agent status after threshold = %q, want stale", st.AgentStatus)
	}
	_, agents := w.snapshot()
	foundStale := false
	for _, ag := range agents {
		if ag.Status == postgrest.AgentStatusStale {
			foundStale = true
		}
		if ag.Status == "done" {
			t.Fatal("silence was turned into a done state")
		}
	}
	if !foundStale {
		t.Fatalf("no stale agent write attempted; agents = %+v", agents)
	}
}

func TestRunBeatsOnFakeClockCadence(t *testing.T) {
	f := clock.NewFake(time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC))
	w := &fakeWriter{}
	s := testScheduler(t, w, f)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- s.Run(ctx) }()

	waitFor(t, "first beat", func() bool { return s.Stats().Beats >= 1 })
	waitFor(t, "timer armed", func() bool { return f.Waiters() >= 1 })
	f.Advance(15 * time.Second)
	waitFor(t, "second beat after one interval", func() bool { return s.Stats().Beats >= 2 })
	waitFor(t, "timer re-armed", func() bool { return f.Waiters() >= 1 })
	f.Advance(15 * time.Second)
	waitFor(t, "third beat", func() bool { return s.Stats().Beats >= 3 })

	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("Run returned %v, want context.Canceled", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Run did not stop on cancel")
	}
}

func TestRunContinuesAfterFailedBeats(t *testing.T) {
	f := clock.NewFake(time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC))
	w := &fakeWriter{err: errWrite}
	s := testScheduler(t, w, f)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- s.Run(ctx) }()
	defer func() {
		cancel()
		<-done
	}()

	waitFor(t, "first failure recorded", func() bool { return s.Stats().Failures >= 1 })
	waitFor(t, "timer armed", func() bool { return f.Waiters() >= 1 })
	f.Advance(15 * time.Second)
	waitFor(t, "schedule continued after failure", func() bool { return s.Stats().Failures >= 2 })
}

func TestShutdownWritesAttentionNeededOnce(t *testing.T) {
	f := clock.NewFake(time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC))
	w := &fakeWriter{}
	s := testScheduler(t, w, f)
	if err := s.Beat(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := s.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := s.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	_, agents := w.snapshot()
	attention := 0
	for _, ag := range agents {
		if ag.Status == postgrest.AgentStatusAttentionNeeded {
			attention++
		}
		if ag.Status == "done" || ag.Status == postgrest.AgentStatusOffline {
			t.Fatalf("shutdown wrote unexpected status %q", ag.Status)
		}
	}
	if attention != 1 {
		t.Fatalf("attention_needed writes = %d, want exactly 1 (idempotent shutdown)", attention)
	}
	if st := s.Stats(); st.AgentStatus != postgrest.AgentStatusAttentionNeeded {
		t.Fatalf("agent status = %q, want attention_needed", st.AgentStatus)
	}
}

func TestSchedulerWithoutAgentWritesOnlyWorkspace(t *testing.T) {
	f := clock.NewFake(time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC))
	w := &fakeWriter{}
	s, err := New(Config{Writer: w, WorkspaceID: "ws-9", DisplayName: "Nine", Clock: f})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Beat(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := s.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	workspaces, agents := w.snapshot()
	if len(workspaces) != 1 || len(agents) != 0 {
		t.Fatalf("workspace/agent writes = %d/%d, want 1/0", len(workspaces), len(agents))
	}
}

func TestNewValidation(t *testing.T) {
	if _, err := New(Config{WorkspaceID: "ws-1", DisplayName: "One"}); err == nil {
		t.Fatal("nil writer accepted")
	}
	if _, err := New(Config{Writer: &fakeWriter{}, DisplayName: "One"}); err == nil {
		t.Fatal("missing workspace_id accepted")
	}
	if _, err := New(Config{Writer: &fakeWriter{}, WorkspaceID: "ws-1"}); err == nil {
		t.Fatal("missing display_name accepted")
	}
}

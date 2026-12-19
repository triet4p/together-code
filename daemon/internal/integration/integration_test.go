// Package integration_test exercises the daemon's real components in
// one observable flow: Realtime change events are consumed into the
// delivery queue, the loopback transport hands messages to the main
// session by long-poll, unacked messages are redelivered after the
// ack timeout with the same event identity, acks stop redelivery, the
// sparse fallback poller reconciles a missed row without duplicating
// a row the Realtime path already delivered, and a blocking question
// wait resolves when the answering side's change event wakes it.
package integration_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sort"
	"sync"
	"testing"
	"time"

	"togethercode/daemon/internal/clock"
	"togethercode/daemon/internal/delivery"
	"togethercode/daemon/internal/fallback"
	"togethercode/daemon/internal/postgrest"
	"togethercode/daemon/internal/proxy"
	"togethercode/daemon/internal/realtime"
	"togethercode/daemon/internal/transport"
)

const (
	testWorkspace = "ws-integration"
	testToken     = "integration-token"
	mainSession   = "main-1"
)

// fakeStore is the proxy.Store surface the question flow needs: one
// in-memory question row the test can flip to answered, plus audit
// appends. Every other operation fails loudly so an unexpected call
// cannot pass silently.
type fakeStore struct {
	mu       sync.Mutex
	question postgrest.QuestionRow
	haveQ    bool
	events   int
}

var errUnused = errors.New("fakeStore: operation not used in this flow")

func (s *fakeStore) InsertQuestion(_ context.Context, in postgrest.QuestionInsert) (postgrest.QuestionRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	s.question = postgrest.QuestionRow{
		ID:            5,
		WorkspaceID:   in.WorkspaceID,
		AskingAgentID: in.AskingAgentID,
		SessionID:     in.SessionID,
		Prompt:        in.Prompt,
		Status:        proxy.QuestionStatusPending,
		TimeoutAt:     in.TimeoutAt,
		CreatedAt:     now,
		UpdatedAt:     now,
	}
	s.haveQ = true
	return s.question, nil
}

func (s *fakeStore) GetQuestion(_ context.Context, _ string, id int64) (postgrest.QuestionRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.haveQ || s.question.ID != id {
		return postgrest.QuestionRow{}, postgrest.ErrNotFound
	}
	return s.question, nil
}

func (s *fakeStore) answer(text string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Date(2026, 12, 20, 10, 5, 0, 0, time.UTC)
	s.question.Status = proxy.QuestionStatusAnswered
	s.question.Answer = &text
	s.question.AnsweredAt = &now
	s.question.UpdatedAt = now
}

func (s *fakeStore) AppendEvent(_ context.Context, _, _, _ string, _ map[string]any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.events++
	return nil
}

func (s *fakeStore) RegisterAgent(context.Context, postgrest.AgentUpsert) (postgrest.AgentRow, error) {
	return postgrest.AgentRow{}, errUnused
}

func (s *fakeStore) PatchAgent(context.Context, string, string, map[string]any) (postgrest.AgentRow, error) {
	return postgrest.AgentRow{}, errUnused
}

func (s *fakeStore) InsertTask(context.Context, postgrest.TaskInsert) (postgrest.TaskRow, error) {
	return postgrest.TaskRow{}, errUnused
}

func (s *fakeStore) GetTask(context.Context, string, int64) (postgrest.TaskRow, error) {
	return postgrest.TaskRow{}, errUnused
}

func (s *fakeStore) ListTasks(context.Context, string, postgrest.TaskFilter) ([]postgrest.TaskRow, error) {
	return nil, errUnused
}

func (s *fakeStore) PatchTask(context.Context, string, int64, string, map[string]any) (postgrest.TaskRow, error) {
	return postgrest.TaskRow{}, errUnused
}

func (s *fakeStore) ListDependencies(context.Context, string) ([]postgrest.DependencyRow, error) {
	return nil, errUnused
}

func (s *fakeStore) InsertDependency(context.Context, string, int64, int64) (postgrest.DependencyRow, error) {
	return postgrest.DependencyRow{}, errUnused
}

func (s *fakeStore) GetWorkspace(context.Context, string) (postgrest.WorkspaceRow, error) {
	return postgrest.WorkspaceRow{}, errUnused
}

func (s *fakeStore) ListPlans(context.Context, string, postgrest.PlanFilter) ([]postgrest.PlanRow, error) {
	return nil, errUnused
}

func (s *fakeStore) GetPlan(context.Context, string, int64) (postgrest.PlanRow, error) {
	return postgrest.PlanRow{}, errUnused
}

func (s *fakeStore) ListInbox(context.Context, string, postgrest.InboxFilter) ([]postgrest.InboxRow, error) {
	return nil, errUnused
}

func (s *fakeStore) GetInbox(context.Context, string, int64) (postgrest.InboxRow, error) {
	return postgrest.InboxRow{}, errUnused
}

// fakeFetcher serves the fallback poller a fixed set of inbox rows:
// one the Realtime path already delivered (must dedup) and one it
// missed (must reconcile into the queue).
type fakeFetcher struct {
	rows []map[string]any
}

func (f fakeFetcher) ListChanged(_ context.Context, table, _ string, _ postgrest.Cursor, _ bool, _ int) ([]map[string]any, error) {
	if table != "inbox" {
		return nil, nil
	}
	return append([]map[string]any(nil), f.rows...), nil
}

type pollResult struct {
	Messages []transport.Envelope `json:"messages"`
	TimedOut bool                 `json:"timed_out"`
}

func doPost(t *testing.T, url, body string, auth bool) (int, []byte) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, url, bytes.NewBufferString(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if auth {
		req.Header.Set("Authorization", "Bearer "+testToken)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, raw
}

func poll(t *testing.T, base string, timeoutMS int64) pollResult {
	t.Helper()
	body := fmt.Sprintf(`{"session_id":%q,"timeout_ms":%d}`, mainSession, timeoutMS)
	status, raw := doPost(t, base+"/messages/poll", body, true)
	if status != http.StatusOK {
		t.Fatalf("poll: status %d: %s", status, raw)
	}
	var out pollResult
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("poll decode: %v: %s", err, raw)
	}
	return out
}

func ack(t *testing.T, base, eventID string) {
	t.Helper()
	status, raw := doPost(t, base+"/messages/ack", fmt.Sprintf(`{"event_id":%q}`, eventID), true)
	if status != http.StatusOK {
		t.Fatalf("ack %s: status %d: %s", eventID, status, raw)
	}
}

func eventIDs(msgs []transport.Envelope) []string {
	ids := make([]string, 0, len(msgs))
	for _, m := range msgs {
		ids = append(ids, m.EventID)
	}
	sort.Strings(ids)
	return ids
}

func waitEnqueued(t *testing.T, q *delivery.Queue, want int) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if q.Metrics().Enqueued >= want {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("queue enqueued = %d, want >= %d", q.Metrics().Enqueued, want)
}

// TestRealtimeToLongPollAckRetryFallbackAndBlockingQuestion drives
// the full cross-component flow in one test over the real queue,
// transport, proxy question wait, and fallback poller.
func TestRealtimeToLongPollAckRetryFallbackAndBlockingQuestion(t *testing.T) {
	fakeClock := clock.NewFake(time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC))
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	queue, err := delivery.New(delivery.Config{Clock: fakeClock, AckTimeout: 30 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	store := &fakeStore{}
	svc, err := proxy.New(proxy.Config{
		Store:       store,
		WorkspaceID: testWorkspace,
		Clock:       fakeClock,
		Logger:      logger,
	})
	if err != nil {
		t.Fatal(err)
	}
	server, err := transport.New(transport.Config{
		Token:       testToken,
		Queue:       queue,
		PollTimeout: 5 * time.Second,
		Proxy:       svc,
		Logger:      logger,
	})
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(server.Handler())
	defer ts.Close()
	defer func() { _ = server.Shutdown(context.Background()) }()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	events := make(chan realtime.ChangeEvent, 16)
	consumeDone := make(chan error, 1)
	go func() { consumeDone <- queue.Consume(ctx, events, nil, nil, logger) }()
	defer func() {
		cancel()
		if err := <-consumeDone; !errors.Is(err, context.Canceled) {
			t.Errorf("Consume: %v, want context.Canceled", err)
		}
	}()

	// The fan-out mirrors the daemon wiring: every change first
	// wakes question waiters, then enters the delivery queue.
	fanOut := func(ev realtime.ChangeEvent) {
		svc.NotifyQuestionChange(ev)
		events <- ev
	}

	inbox42 := map[string]any{
		"id": float64(42), "workspace_id": testWorkspace, "dedup_key": "dk-42",
		"message": "hello", "status": "pending", "target_agent_id": "main-1",
		"created_at": "2026-12-20T10:00:00Z", "updated_at": "2026-12-20T10:00:00Z",
	}
	fanOut(realtime.ChangeEvent{
		Type: realtime.EventInsert, Table: "inbox", Record: inbox42,
		RecordID: "42", WorkspaceID: testWorkspace, HasWorkspaceID: true,
	})
	// Realtime redelivery of the same row must collapse to one item.
	fanOut(realtime.ChangeEvent{
		Type: realtime.EventInsert, Table: "inbox", Record: inbox42,
		RecordID: "42", WorkspaceID: testWorkspace, HasWorkspaceID: true,
	})
	fanOut(realtime.ChangeEvent{
		Type: realtime.EventInsert, Table: "events", Record: map[string]any{
			"id": float64(7), "workspace_id": testWorkspace, "event_id": "evt-9",
			"kind": "note.added", "payload": map[string]any{"text": "x"},
			"created_at": "2026-12-20T10:00:01Z", "updated_at": "2026-12-20T10:00:01Z",
		},
		RecordID: "7", WorkspaceID: testWorkspace, HasWorkspaceID: true,
	})
	waitEnqueued(t, queue, 2)
	if got := queue.Metrics().Duplicates; got != 1 {
		t.Fatalf("duplicates after redelivery = %d, want 1", got)
	}

	// Unauthenticated poll is refused before anything is handed out.
	if status, _ := doPost(t, ts.URL+"/messages/poll", `{"session_id":"main-1"}`, false); status != http.StatusUnauthorized {
		t.Fatalf("unauthenticated poll status = %d, want 401", status)
	}
	if status, raw := doPost(t, ts.URL+"/sessions/register", `{"session_id":"main-1","role":"main"}`, true); status != http.StatusOK {
		t.Fatalf("register: status %d: %s", status, raw)
	}

	first := poll(t, ts.URL, 2000)
	if got, want := eventIDs(first.Messages), []string{"evt-9", "inbox:42"}; fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("first poll event_ids = %v, want %v", got, want)
	}
	for _, m := range first.Messages {
		if m.Seq == 0 {
			t.Fatalf("envelope without seq: %+v", m)
		}
	}

	// No ack within the ack timeout: the same event identities are
	// redelivered on the next poll (at-least-once retry).
	fakeClock.Advance(31 * time.Second)
	second := poll(t, ts.URL, 2000)
	if got, want := eventIDs(second.Messages), []string{"evt-9", "inbox:42"}; fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("retry poll event_ids = %v, want %v", got, want)
	}
	if got := queue.Metrics().Retries; got < 2 {
		t.Fatalf("retries = %d, want >= 2 (both items redelivered)", got)
	}

	ack(t, ts.URL, "inbox:42")
	ack(t, ts.URL, "evt-9")
	ack(t, ts.URL, "inbox:42") // idempotent re-ack

	// Acked items never redeliver, even after another timeout window.
	fakeClock.Advance(31 * time.Second)
	if out := poll(t, ts.URL, 200); len(out.Messages) != 0 || !out.TimedOut {
		t.Fatalf("poll after ack = %+v, want empty timed_out", out)
	}

	// Fallback reconciliation in the same flow: the row already
	// delivered via Realtime dedups against the shared store, and
	// the missed row is enqueued and delivered.
	poller, err := fallback.New(fallback.Config{
		Fetcher: fakeFetcher{rows: []map[string]any{
			inbox42,
			{
				"id": float64(43), "workspace_id": testWorkspace, "dedup_key": "dk-43",
				"message": "missed while realtime was down", "status": "pending",
				"target_agent_id": "main-1",
				"created_at":      "2026-12-20T10:01:00Z", "updated_at": "2026-12-20T10:01:00Z",
			},
		}},
		Queue:       queue,
		WorkspaceID: testWorkspace,
		Tables:      []string{"inbox"},
		Clock:       fakeClock,
		Logger:      logger,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := poller.PollOnce(ctx); err != nil {
		t.Fatalf("fallback PollOnce: %v", err)
	}
	stats := poller.Stats()
	if stats.RowsEnqueued != 1 || stats.RowsDeduped != 1 {
		t.Fatalf("fallback stats enqueued=%d deduped=%d, want 1/1", stats.RowsEnqueued, stats.RowsDeduped)
	}
	third := poll(t, ts.URL, 2000)
	if got, want := eventIDs(third.Messages), []string{"inbox:43"}; fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("fallback poll event_ids = %v, want %v", got, want)
	}
	ack(t, ts.URL, "inbox:43")

	// Blocking question: create over HTTP, hold a wait, then the
	// answering side's row update arrives as a Realtime change. The
	// fan-out wakes the waiter, which re-reads the answered row.
	status, raw := doPost(t, ts.URL+"/questions", `{"prompt":"ship it?"}`, true)
	if status != http.StatusCreated {
		t.Fatalf("create question: status %d: %s", status, raw)
	}
	type waitOutcome struct {
		status int
		body   []byte
		err    error
	}
	waitDone := make(chan waitOutcome, 1)
	go func() {
		req, err := http.NewRequest(http.MethodPost, ts.URL+"/questions/5/wait", bytes.NewBufferString(`{}`))
		if err != nil {
			waitDone <- waitOutcome{err: err}
			return
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+testToken)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			waitDone <- waitOutcome{err: err}
			return
		}
		defer func() { _ = resp.Body.Close() }()
		b, err := io.ReadAll(resp.Body)
		waitDone <- waitOutcome{status: resp.StatusCode, body: b, err: err}
	}()
	time.Sleep(150 * time.Millisecond)

	store.answer("yes, ship it")
	fanOut(realtime.ChangeEvent{
		Type: realtime.EventUpdate, Table: "questions", Record: map[string]any{
			"id": float64(5), "workspace_id": testWorkspace, "status": "answered",
			"answer":     "yes, ship it",
			"created_at": "2026-12-20T10:00:00Z", "updated_at": "2026-12-20T10:05:00Z",
		},
		RecordID: "5", WorkspaceID: testWorkspace, HasWorkspaceID: true,
	})

	select {
	case out := <-waitDone:
		if out.err != nil {
			t.Fatalf("wait request: %v", out.err)
		}
		if out.status != http.StatusOK {
			t.Fatalf("wait: status %d: %s", out.status, out.body)
		}
		var resolved struct {
			QuestionID int64  `json:"question_id"`
			Status     string `json:"status"`
			Answer     string `json:"answer"`
		}
		if err := json.Unmarshal(out.body, &resolved); err != nil {
			t.Fatalf("wait decode: %v: %s", err, out.body)
		}
		if resolved.QuestionID != 5 || resolved.Status != "answered" || resolved.Answer != "yes, ship it" {
			t.Fatalf("wait resolved = %+v, want answered with stored answer; body %s", resolved, out.body)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("blocking wait did not resolve after the answer change")
	}

	// The answered row stays on the store untouched by the wait.
	row, err := svc.GetQuestion(context.Background(), 5)
	if err != nil {
		t.Fatalf("get question after wait: %v", err)
	}
	if row.Status != proxy.QuestionStatusAnswered {
		t.Fatalf("stored question status = %q, want answered", row.Status)
	}
}

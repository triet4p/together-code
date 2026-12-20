package proxy_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"togethercode/daemon/internal/clock"
	"togethercode/daemon/internal/postgrest"
	"togethercode/daemon/internal/proxy"
	"togethercode/daemon/internal/realtime"
)

// questionState is a stateful mock of the questions table: the
// insert captures the wire fields, GET serves the current row, and
// setAnswered flips the stored row the way a phone-side answer
// would. Every request lands in mockPostgrest for method audits.
type questionState struct {
	mu          sync.Mutex
	present     bool
	askingAgent *string
	sessionID   *string
	prompt      string
	timeoutAt   *string
	status      string
	answer      *string
	answeredAt  *string
}

func (s *questionState) handler(w http.ResponseWriter, r *http.Request, body []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	switch {
	case r.Method == http.MethodPost && r.URL.Path == "/rest/v1/questions":
		var in map[string]any
		_ = json.Unmarshal(body, &in)
		s.present = true
		s.prompt, _ = in["prompt"].(string)
		s.askingAgent = strField(in, "asking_agent_id")
		s.sessionID = strField(in, "session_id")
		s.timeoutAt = strField(in, "timeout_at")
		s.status = "pending"
		respond(w, http.StatusCreated, s.renderLocked())
	case r.Method == http.MethodGet && r.URL.Path == "/rest/v1/questions":
		if !s.present {
			respond(w, http.StatusOK, `[]`)
			return
		}
		respond(w, http.StatusOK, s.renderLocked())
	case r.Method == http.MethodPost && r.URL.Path == "/rest/v1/events":
		respond(w, http.StatusCreated, `{}`)
	default:
		respond(w, http.StatusNotFound, `{}`)
	}
}

func strField(m map[string]any, key string) *string {
	if v, ok := m[key].(string); ok {
		return &v
	}
	return nil
}

func nullableJSONStr(p *string) string {
	if p == nil {
		return "null"
	}
	return fmt.Sprintf("%q", *p)
}

func (s *questionState) renderLocked() string {
	return fmt.Sprintf(`[{"id":7,"workspace_id":"ws-1","asking_agent_id":%s,"session_id":%s,`+
		`"prompt":%q,"status":%q,"answer":%s,"timeout_at":%s,"answered_at":%s,`+
		`"created_at":"2026-12-20T09:00:00Z","updated_at":"2026-12-20T09:00:00Z"}]`,
		nullableJSONStr(s.askingAgent), nullableJSONStr(s.sessionID),
		s.prompt, s.status, nullableJSONStr(s.answer),
		nullableJSONStr(s.timeoutAt), nullableJSONStr(s.answeredAt))
}

func (s *questionState) setAnswered(answer string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.status = "answered"
	s.answer = &answer
	at := "2026-12-20T10:05:00Z"
	s.answeredAt = &at
}

func newQuestionService(t *testing.T, st *questionState, clk clock.Clock) (*proxy.Service, *mockPostgrest) {
	t.Helper()
	mock := &mockPostgrest{handler: st.handler}
	srv := httptest.NewServer(http.HandlerFunc(mock.serveHTTP))
	t.Cleanup(srv.Close)
	client, err := postgrest.New(postgrest.Config{
		BaseURL: srv.URL,
		APIKey:  fakeAPIKey,
		Retry: postgrest.RetryConfig{
			MaxAttempts: 3,
			BaseDelay:   time.Millisecond,
			MaxDelay:    5 * time.Millisecond,
			RandFloat:   func() float64 { return 0 },
			Sleep:       func(context.Context, time.Duration) error { return nil },
		},
	})
	if err != nil {
		t.Fatalf("postgrest.New: %v", err)
	}
	cfg := proxy.Config{
		Store:       client,
		WorkspaceID: "ws-1",
		NewEventID:  func() string { return "evt-q1" },
	}
	if clk != nil {
		cfg.Clock = clk
	} else {
		cfg.Now = func() time.Time { return time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC) }
	}
	svc, err := proxy.New(cfg)
	if err != nil {
		t.Fatalf("proxy.New: %v", err)
	}
	return svc, mock
}

func waitForCond(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func questionGets(mock *mockPostgrest) int {
	n := 0
	for _, r := range mock.requests() {
		if r.method == http.MethodGet && r.path == "/rest/v1/questions" {
			n++
		}
	}
	return n
}

func assertNoDelete(t *testing.T, mock *mockPostgrest) {
	t.Helper()
	for _, r := range mock.requests() {
		if r.method == http.MethodDelete {
			t.Fatalf("unexpected DELETE %s (question rows are never deleted)", r.path)
		}
	}
}

func questionNotice(id int64) realtime.ChangeEvent {
	return realtime.ChangeEvent{
		Type: "UPDATE", Table: "questions", RecordID: fmt.Sprint(id),
		WorkspaceID: "ws-1", HasWorkspaceID: true,
		Record: map[string]any{"id": float64(id), "status": "answered", "answer": "fabricated"},
	}
}

func TestCreateQuestionRoundtripAuditAndValidation(t *testing.T) {
	st := &questionState{}
	svc, mock := newQuestionService(t, st, nil)

	timeout := int64(60_000)
	row, err := svc.CreateQuestion(context.Background(), proxy.CreateQuestionInput{
		AskingAgentID: strPtr("agent-1"),
		SessionID:     strPtr("sess-1"),
		Prompt:        "Which\ndeploy target?",
		TimeoutMS:     &timeout,
	})
	if err != nil {
		t.Fatalf("CreateQuestion: %v", err)
	}
	if row.ID != 7 || row.Status != "pending" || row.Prompt != "Which\ndeploy target?" {
		t.Fatalf("unexpected row: %+v", row)
	}
	if row.Answer != nil || row.TimeoutAt == nil {
		t.Fatalf("new row must have no answer and a timeout_at: %+v", row)
	}
	if got := row.TimeoutAt.Format(time.RFC3339); got != "2026-12-20T10:01:00Z" {
		t.Fatalf("timeout_at = %q, want 2026-12-20T10:01:00Z", got)
	}

	// Insert body carries no answer/status: the row starts pending.
	for _, r := range mock.requests() {
		if r.method == http.MethodPost && r.path == "/rest/v1/questions" {
			body := decodeBody(t, r.body)
			if _, ok := body["answer"]; ok {
				t.Fatalf("insert body must not carry answer: %v", body)
			}
			if _, ok := body["status"]; ok {
				t.Fatalf("insert body must not carry status: %v", body)
			}
		}
	}

	// Exactly one audit event, ids only — never prompt text.
	events := eventRequests(t, mock)
	if len(events) != 1 || events[0]["kind"] != proxy.EventQuestionCreated {
		t.Fatalf("audit events = %v, want one question.created", events)
	}
	payload := events[0]["payload"].(map[string]any)
	if payload["question_id"] != float64(7) || payload["asking_agent_id"] != "agent-1" {
		t.Fatalf("audit payload = %v", payload)
	}
	if strings.Contains(fmt.Sprint(payload), "deploy target") {
		t.Fatalf("audit payload must not carry prompt text: %v", payload)
	}

	got, err := svc.GetQuestion(context.Background(), row.ID)
	if err != nil {
		t.Fatalf("GetQuestion: %v", err)
	}
	if got.Prompt != row.Prompt || got.Status != "pending" {
		t.Fatalf("roundtrip row = %+v", got)
	}

	// Validation failures write nothing.
	before := len(mock.writes())
	if _, err := svc.CreateQuestion(context.Background(), proxy.CreateQuestionInput{Prompt: "  "}); !errors.Is(err, proxy.ErrInvalid) {
		t.Fatalf("empty prompt err = %v, want ErrInvalid", err)
	}
	neg := int64(-5)
	if _, err := svc.CreateQuestion(context.Background(), proxy.CreateQuestionInput{Prompt: "q", TimeoutMS: &neg}); !errors.Is(err, proxy.ErrInvalid) {
		t.Fatalf("negative timeout err = %v, want ErrInvalid", err)
	}
	if len(mock.writes()) != before {
		t.Fatalf("validation failures must not write; writes %d -> %d", before, len(mock.writes()))
	}
	assertNoDelete(t, mock)
}

type waitOutcome struct {
	res proxy.WaitQuestionResult
	err error
}

func startWait(svc *proxy.Service, ctx context.Context, id int64, in proxy.WaitQuestionInput) chan waitOutcome {
	done := make(chan waitOutcome, 1)
	go func() {
		res, err := svc.WaitQuestion(ctx, id, in)
		done <- waitOutcome{res: res, err: err}
	}()
	return done
}

func TestWaitResolvesOnlyFromStoredRowOnAnswerEvent(t *testing.T) {
	st := &questionState{present: true, prompt: "Ship?", status: "pending"}
	svc, mock := newQuestionService(t, st, nil)

	done := startWait(svc, context.Background(), 7, proxy.WaitQuestionInput{})
	// The waiter registers before its first read, so observing the
	// initial GET proves registration happened.
	waitForCond(t, "initial read", func() bool { return questionGets(mock) >= 1 })

	// A change event claiming an answer while the DB row is still
	// pending must not resolve the wait: events are wake-up hints.
	svc.NotifyQuestionChange(questionNotice(7))
	// Wrong table and wrong workspace notices are ignored outright.
	svc.NotifyQuestionChange(realtime.ChangeEvent{Type: "UPDATE", Table: "tasks", RecordID: "7", WorkspaceID: "ws-1", HasWorkspaceID: true})
	svc.NotifyQuestionChange(realtime.ChangeEvent{Type: "UPDATE", Table: "questions", RecordID: "7", WorkspaceID: "ws-2", HasWorkspaceID: true})
	select {
	case out := <-done:
		t.Fatalf("wait resolved from event payload alone: %+v err=%v", out.res, out.err)
	case <-time.After(80 * time.Millisecond):
	}

	st.setAnswered("Yes, ship it")
	svc.NotifyQuestionChange(questionNotice(7))
	select {
	case out := <-done:
		if out.err != nil {
			t.Fatalf("WaitQuestion: %v", out.err)
		}
		if out.res.Status != proxy.QuestionStatusAnswered {
			t.Fatalf("status = %q, want answered", out.res.Status)
		}
		if out.res.Question.Answer == nil || *out.res.Question.Answer != "Yes, ship it" {
			t.Fatalf("answer = %v, want stored answer", out.res.Question.Answer)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("wait did not resolve on answer event")
	}
	assertNoDelete(t, mock)
}

func TestWaitPreAnsweredReturnsImmediately(t *testing.T) {
	st := &questionState{present: true, prompt: "Ready?", status: "pending"}
	st.setAnswered("Already answered")
	svc, _ := newQuestionService(t, st, nil)

	done := startWait(svc, context.Background(), 7, proxy.WaitQuestionInput{})
	select {
	case out := <-done:
		if out.err != nil {
			t.Fatalf("WaitQuestion: %v", out.err)
		}
		if out.res.Status != proxy.QuestionStatusAnswered || out.res.Question.Answer == nil || *out.res.Question.Answer != "Already answered" {
			t.Fatalf("result = %+v", out.res)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("pre-answered wait did not return immediately")
	}
}

func TestWaitTimeoutFakeClockLeavesRow(t *testing.T) {
	fake := clock.NewFake(time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC))
	st := &questionState{}
	svc, mock := newQuestionService(t, st, fake)

	timeout := int64(5_000)
	row, err := svc.CreateQuestion(context.Background(), proxy.CreateQuestionInput{Prompt: "Anyone there?", TimeoutMS: &timeout})
	if err != nil {
		t.Fatalf("CreateQuestion: %v", err)
	}
	if row.TimeoutAt == nil {
		t.Fatalf("timeout_at not stored: %+v", row)
	}

	done := startWait(svc, context.Background(), row.ID, proxy.WaitQuestionInput{})
	waitForCond(t, "wait timer armed", func() bool { return fake.Waiters() >= 1 })
	select {
	case out := <-done:
		t.Fatalf("wait resolved before deadline: %+v", out.res)
	default:
	}

	fake.Advance(5 * time.Second)
	select {
	case out := <-done:
		if out.err != nil {
			t.Fatalf("WaitQuestion: %v", out.err)
		}
		if out.res.Status != proxy.QuestionStatusTimedOut {
			t.Fatalf("status = %q, want timed_out", out.res.Status)
		}
		if out.res.Question.Answer != nil {
			t.Fatalf("timeout result must carry no answer, got %q", *out.res.Question.Answer)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("wait did not time out at deadline")
	}

	// The row survives the timeout untouched and stays readable.
	got, err := svc.GetQuestion(context.Background(), row.ID)
	if err != nil {
		t.Fatalf("GetQuestion after timeout: %v", err)
	}
	if got.Status != "pending" {
		t.Fatalf("row status after wait timeout = %q, want pending (row unmodified)", got.Status)
	}
	assertNoDelete(t, mock)
}

func TestSubSecondStoredDeadlineFiresAtExactInstant(t *testing.T) {
	fake := clock.NewFake(time.Date(2026, 12, 20, 10, 0, 0, 400_000_000, time.UTC))
	st := &questionState{}
	svc, mock := newQuestionService(t, st, fake)

	timeout := int64(1_500)
	row, err := svc.CreateQuestion(context.Background(), proxy.CreateQuestionInput{Prompt: "Precise?", TimeoutMS: &timeout})
	if err != nil {
		t.Fatalf("CreateQuestion: %v", err)
	}
	if st.timeoutAt == nil || *st.timeoutAt != "2026-12-20T10:00:01.9Z" {
		t.Fatalf("stored timeout_at = %v, want sub-second precision", st.timeoutAt)
	}
	wantDeadline := time.Date(2026, 12, 20, 10, 0, 1, 900_000_000, time.UTC)
	if row.TimeoutAt == nil || !row.TimeoutAt.Equal(wantDeadline) {
		t.Fatalf("timeout_at = %v, want %v", row.TimeoutAt, wantDeadline)
	}

	done := startWait(svc, context.Background(), row.ID, proxy.WaitQuestionInput{})
	waitForCond(t, "wait timer armed", func() bool { return fake.Waiters() >= 1 })
	fake.Advance(1499 * time.Millisecond)
	select {
	case out := <-done:
		t.Fatalf("wait fired before the sub-second deadline: %+v", out.res)
	default:
	}
	fake.Advance(time.Millisecond)
	select {
	case out := <-done:
		if out.err != nil || out.res.Status != proxy.QuestionStatusTimedOut {
			t.Fatalf("result = %+v err=%v, want timed_out at the deadline", out.res, out.err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("wait did not fire at the sub-second deadline")
	}
	assertNoDelete(t, mock)
}

func TestWaitPerRequestTimeoutOverridesStoredDeadline(t *testing.T) {
	fake := clock.NewFake(time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC))
	st := &questionState{}
	svc, mock := newQuestionService(t, st, fake)

	stored := int64(3_600_000)
	row, err := svc.CreateQuestion(context.Background(), proxy.CreateQuestionInput{Prompt: "Slow?", TimeoutMS: &stored})
	if err != nil {
		t.Fatalf("CreateQuestion: %v", err)
	}
	own := int64(2_000)
	done := startWait(svc, context.Background(), row.ID, proxy.WaitQuestionInput{TimeoutMS: &own})
	waitForCond(t, "wait timer armed", func() bool { return fake.Waiters() >= 1 })
	fake.Advance(2 * time.Second)
	select {
	case out := <-done:
		if out.err != nil || out.res.Status != proxy.QuestionStatusTimedOut {
			t.Fatalf("result = %+v err=%v, want timed_out", out.res, out.err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("per-request timeout did not fire")
	}
	assertNoDelete(t, mock)
}

func TestWaitAbortReleasesWaiterAndLeavesRow(t *testing.T) {
	st := &questionState{present: true, prompt: "Hold?", status: "pending"}
	svc, mock := newQuestionService(t, st, nil)

	// Warm the mock connection first so its keep-alive goroutines
	// are inside the baseline; the check then isolates the waiter's.
	if _, err := svc.GetQuestion(context.Background(), 7); err != nil {
		t.Fatalf("warmup GetQuestion: %v", err)
	}
	baseline := runtime.NumGoroutine()
	ctx, cancel := context.WithCancel(context.Background())
	done := startWait(svc, ctx, 7, proxy.WaitQuestionInput{})
	waitForCond(t, "initial read", func() bool { return questionGets(mock) >= 1 })
	cancel()

	select {
	case out := <-done:
		if !errors.Is(out.err, context.Canceled) {
			t.Fatalf("abort err = %v, want context.Canceled", out.err)
		}
		if out.res.Question.Answer != nil {
			t.Fatalf("abort result must carry no answer: %+v", out.res.Question)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("wait did not release on abort")
	}
	waitForCond(t, "goroutine count back near baseline", func() bool {
		return runtime.NumGoroutine() <= baseline+2
	})

	// A late notice for the aborted waiter is harmless, and the
	// row is still there, pending, with no DELETE ever issued.
	svc.NotifyQuestionChange(questionNotice(7))
	got, err := svc.GetQuestion(context.Background(), 7)
	if err != nil {
		t.Fatalf("GetQuestion after abort: %v", err)
	}
	if got.Status != "pending" {
		t.Fatalf("row status after abort = %q, want pending", got.Status)
	}
	assertNoDelete(t, mock)
}

func TestConcurrentWaitersAllResolveOnAnswer(t *testing.T) {
	st := &questionState{present: true, prompt: "Both?", status: "pending"}
	svc, mock := newQuestionService(t, st, nil)

	done1 := startWait(svc, context.Background(), 7, proxy.WaitQuestionInput{})
	done2 := startWait(svc, context.Background(), 7, proxy.WaitQuestionInput{})
	waitForCond(t, "both waiters registered (initial reads)", func() bool { return questionGets(mock) >= 2 })

	st.setAnswered("Broadcast answer")
	svc.NotifyQuestionChange(questionNotice(7))
	for i, done := range []chan waitOutcome{done1, done2} {
		select {
		case out := <-done:
			if out.err != nil {
				t.Fatalf("waiter %d: %v", i, out.err)
			}
			if out.res.Status != proxy.QuestionStatusAnswered || out.res.Question.Answer == nil || *out.res.Question.Answer != "Broadcast answer" {
				t.Fatalf("waiter %d result = %+v", i, out.res)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("waiter %d did not resolve", i)
		}
	}
	assertNoDelete(t, mock)
}

func TestWaitUnknownQuestionNotFound(t *testing.T) {
	st := &questionState{} // no row: GET answers []
	svc, _ := newQuestionService(t, st, nil)
	_, err := svc.WaitQuestion(context.Background(), 7, proxy.WaitQuestionInput{})
	if !errors.Is(err, proxy.ErrNotFound) {
		t.Fatalf("err = %v, want ErrNotFound", err)
	}
	if _, err := svc.GetQuestion(context.Background(), 7); !errors.Is(err, proxy.ErrNotFound) {
		t.Fatalf("get err = %v, want ErrNotFound", err)
	}
}

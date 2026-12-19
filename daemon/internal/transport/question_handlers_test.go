package transport_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"togethercode/daemon/internal/realtime"
)

const pendingQuestionRow = `[{"id":7,"workspace_id":"ws-1","asking_agent_id":null,"session_id":null,` +
	`"prompt":"Deploy?","status":"pending","answer":null,"timeout_at":null,"answered_at":null,` +
	`"created_at":"2026-12-20T09:00:00Z","updated_at":"2026-12-20T09:00:00Z"}]`

const answeredQuestionRow = `[{"id":7,"workspace_id":"ws-1","asking_agent_id":null,"session_id":null,` +
	`"prompt":"Deploy?","status":"answered","answer":"Deploy on Friday",` +
	`"timeout_at":null,"answered_at":"2026-12-20T10:05:00Z",` +
	`"created_at":"2026-12-20T09:00:00Z","updated_at":"2026-12-20T09:00:00Z"}]`

type httpQuestionState struct {
	mu       sync.Mutex
	answered bool
}

func (s *httpQuestionState) handler(w http.ResponseWriter, r *http.Request, body []byte) {
	s.mu.Lock()
	answered := s.answered
	s.mu.Unlock()
	switch {
	case r.Method == http.MethodPost && r.URL.Path == "/rest/v1/questions":
		proxyRespond(w, http.StatusCreated, pendingQuestionRow)
	case r.Method == http.MethodGet && r.URL.Path == "/rest/v1/questions":
		if answered {
			proxyRespond(w, http.StatusOK, answeredQuestionRow)
		} else {
			proxyRespond(w, http.StatusOK, pendingQuestionRow)
		}
	case r.Method == http.MethodPost && r.URL.Path == "/rest/v1/events":
		proxyRespond(w, http.StatusCreated, `{}`)
	default:
		proxyRespond(w, http.StatusNotFound, `{}`)
	}
}

func (s *httpQuestionState) setAnswered() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.answered = true
}

func upstreamQuestionGets(mock *proxyMock) int {
	mock.mu.Lock()
	defer mock.mu.Unlock()
	n := 0
	for i, p := range mock.paths {
		if p == "/rest/v1/questions" && mock.methods[i] == http.MethodGet {
			n++
		}
	}
	return n
}

func waitForUpstream(t *testing.T, what string, cond func() bool) {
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

func assertNoUpstreamDelete(t *testing.T, mock *proxyMock) {
	t.Helper()
	mock.mu.Lock()
	defer mock.mu.Unlock()
	for _, m := range mock.methods {
		if m == http.MethodDelete {
			t.Fatal("unexpected upstream DELETE (question rows are never deleted)")
		}
	}
}

type httpWaitResult struct {
	status int
	raw    []byte
	err    error
}

func startHTTPWait(url string, body string) chan httpWaitResult {
	done := make(chan httpWaitResult, 1)
	go func() {
		req, err := http.NewRequest(http.MethodPost, url, strings.NewReader(body))
		if err != nil {
			done <- httpWaitResult{err: err}
			return
		}
		req.Header.Set("Authorization", "Bearer "+fakeToken)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			done <- httpWaitResult{err: err}
			return
		}
		defer func() { _ = resp.Body.Close() }()
		raw, err := io.ReadAll(resp.Body)
		done <- httpWaitResult{status: resp.StatusCode, raw: raw, err: err}
	}()
	return done
}

func TestQuestionEndpointsCreateReadWaitAnswered(t *testing.T) {
	st := &httpQuestionState{}
	srv, ts, mock := newProxyTestServer(t, st.handler, nil, nil)

	status, raw := doJSON(t, http.MethodPost, ts.URL+"/questions", fakeToken, map[string]any{
		"prompt": "Deploy?", "timeout_ms": 60000,
	})
	if status != http.StatusCreated {
		t.Fatalf("create question: status %d body %s", status, raw)
	}
	var created map[string]any
	if err := json.Unmarshal(raw, &created); err != nil {
		t.Fatalf("decode create response: %v", err)
	}
	if created["status"] != "pending" || created["answer"] != nil {
		t.Fatalf("created row = %v", created)
	}

	status, raw = doJSON(t, http.MethodGet, ts.URL+"/questions/7", fakeToken, nil)
	if status != http.StatusOK {
		t.Fatalf("get question: status %d body %s", status, raw)
	}

	done := startHTTPWait(ts.URL+"/questions/7/wait", `{}`)
	waitForUpstream(t, "wait initial read", func() bool { return upstreamQuestionGets(mock) >= 2 })

	st.setAnswered()
	srv.ProxyService().NotifyQuestionChange(realtime.ChangeEvent{
		Type: "UPDATE", Table: "questions", RecordID: "7",
		WorkspaceID: "ws-1", HasWorkspaceID: true,
	})

	select {
	case res := <-done:
		if res.err != nil {
			t.Fatalf("wait request: %v", res.err)
		}
		if res.status != http.StatusOK {
			t.Fatalf("wait status %d body %s", res.status, res.raw)
		}
		var out struct {
			QuestionID int64  `json:"question_id"`
			Status     string `json:"status"`
			Answer     string `json:"answer"`
			Question   struct {
				Status string `json:"status"`
			} `json:"question"`
		}
		if err := json.Unmarshal(res.raw, &out); err != nil {
			t.Fatalf("decode wait response: %v", err)
		}
		if out.QuestionID != 7 || out.Status != "answered" || out.Answer != "Deploy on Friday" || out.Question.Status != "answered" {
			t.Fatalf("wait response = %+v body %s", out, res.raw)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("held wait did not resolve on answer")
	}
	assertNoUpstreamDelete(t, mock)
}

func TestQuestionWaitTimeoutNoAnswerFieldAndRowRetained(t *testing.T) {
	st := &httpQuestionState{}
	_, ts, mock := newProxyTestServer(t, st.handler, nil, nil)

	status, raw := doJSON(t, http.MethodPost, ts.URL+"/questions/7/wait", fakeToken, map[string]any{
		"timeout_ms": 120,
	})
	if status != http.StatusOK {
		t.Fatalf("wait timeout: status %d body %s", status, raw)
	}
	if bytes.Contains(raw, []byte(`"answer"`)) {
		t.Fatalf("timeout response must contain no answer field value: %s", raw)
	}
	var out struct {
		Status string `json:"status"`
	}
	if err := json.Unmarshal(raw, &out); err != nil || out.Status != "timed_out" {
		t.Fatalf("timeout response = %s err=%v", raw, err)
	}

	// Row retained and still pending after the wait timed out.
	status, raw = doJSON(t, http.MethodGet, ts.URL+"/questions/7", fakeToken, nil)
	if status != http.StatusOK || !bytes.Contains(raw, []byte(`"status":"pending"`)) {
		t.Fatalf("get after timeout: status %d body %s", status, raw)
	}
	assertNoUpstreamDelete(t, mock)
}

func TestQuestionWaitAbortReleasesAndRowRetained(t *testing.T) {
	st := &httpQuestionState{}
	_, ts, mock := newProxyTestServer(t, st.handler, nil, nil)

	ctx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/questions/7/wait", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("NewRequestWithContext: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+fakeToken)
	req.Header.Set("Content-Type", "application/json")

	done := make(chan error, 1)
	go func() {
		resp, err := http.DefaultClient.Do(req)
		if resp != nil {
			_ = resp.Body.Close()
		}
		done <- err
	}()
	waitForUpstream(t, "wait initial read", func() bool { return upstreamQuestionGets(mock) >= 1 })
	cancel()

	select {
	case err := <-done:
		if err == nil {
			t.Fatal("aborted wait request unexpectedly succeeded")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("client abort did not release the request")
	}

	// Server still responsive; row retained, pending, never deleted.
	status, raw := doJSON(t, http.MethodGet, ts.URL+"/questions/7", fakeToken, nil)
	if status != http.StatusOK || !bytes.Contains(raw, []byte(`"status":"pending"`)) {
		t.Fatalf("get after abort: status %d body %s", status, raw)
	}
	assertNoUpstreamDelete(t, mock)
}

func TestQuestionCreateValidationOverHTTP(t *testing.T) {
	_, ts, mock := newProxyTestServer(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		proxyRespond(w, http.StatusInternalServerError, `{}`)
	}, nil, nil)

	status, _ := doJSON(t, http.MethodPost, ts.URL+"/questions", fakeToken, map[string]any{"prompt": "  "})
	if status != http.StatusBadRequest {
		t.Fatalf("empty prompt: status %d, want 400", status)
	}
	status, _ = doJSON(t, http.MethodPost, ts.URL+"/questions", fakeToken, map[string]any{"prompt": "q", "timeout_ms": -1})
	if status != http.StatusBadRequest {
		t.Fatalf("negative timeout_ms: status %d, want 400", status)
	}
	if mock.count() != 0 {
		t.Fatalf("invalid creates reached PostgREST %d times", mock.count())
	}
}

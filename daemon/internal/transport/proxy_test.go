package transport_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"togethercode/daemon/internal/logging"
	"togethercode/daemon/internal/postgrest"
	"togethercode/daemon/internal/proxy"
	"togethercode/daemon/internal/transport"
)

const fakeProxyAPIKey = "sb_publishable_FAKEKEY-for-proxy-http-tests"
const fakeUpstreamSecret = "upstream-secret-value-must-not-leak-4242"

type proxyMock struct {
	mu      sync.Mutex
	methods []string
	paths   []string
	handler func(w http.ResponseWriter, r *http.Request, body []byte)
}

func (m *proxyMock) serveHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	m.mu.Lock()
	m.methods = append(m.methods, r.Method)
	m.paths = append(m.paths, r.URL.Path)
	m.mu.Unlock()
	m.handler(w, r, body)
}

func (m *proxyMock) count() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.paths)
}

func (m *proxyMock) writes() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	n := 0
	for _, method := range m.methods {
		if method != http.MethodGet {
			n++
		}
	}
	return n
}

func proxyRespond(w http.ResponseWriter, status int, body string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write([]byte(body))
}

func newProxyTestServer(t *testing.T, handler func(w http.ResponseWriter, r *http.Request, body []byte), logger *slog.Logger, redactor *logging.Redactor) (*transport.Server, *httptest.Server, *proxyMock) {
	t.Helper()
	mock := &proxyMock{handler: handler}
	upstream := httptest.NewServer(http.HandlerFunc(mock.serveHTTP))
	t.Cleanup(upstream.Close)
	client, err := postgrest.New(postgrest.Config{
		BaseURL:  upstream.URL,
		APIKey:   fakeProxyAPIKey,
		Logger:   logger,
		Redactor: redactor,
		Retry: postgrest.RetryConfig{
			MaxAttempts: 2, BaseDelay: time.Millisecond, MaxDelay: 5 * time.Millisecond,
			RandFloat: func() float64 { return 0 },
			Sleep:     func(context.Context, time.Duration) error { return nil },
		},
	})
	if err != nil {
		t.Fatalf("postgrest.New: %v", err)
	}
	svc, err := proxy.New(proxy.Config{Store: client, WorkspaceID: "ws-1", Logger: logger})
	if err != nil {
		t.Fatalf("proxy.New: %v", err)
	}
	srv, err := transport.New(transport.Config{
		Token:       fakeToken,
		Queue:       newTestQueue(t),
		PollTimeout: 350 * time.Millisecond,
		Proxy:       svc,
		Logger:      logger,
		WorkspaceID: "ws-1",
	})
	if err != nil {
		t.Fatalf("transport.New: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	t.Cleanup(srv.Close)
	return srv, ts, mock
}

func taskRowHTTP(state string) string {
	return `[{"id":7,"workspace_id":"ws-1","plan_id":null,"title":"Task","state":"` + state + `",` +
		`"assignee_agent_id":null,"blocked_reason":null,"blocked_next_action":null,` +
		`"evidence_link":null,"evidence_ref_id":null,"evidence_digest":null,` +
		`"created_at":"2026-12-20T09:00:00Z","updated_at":"2026-12-20T09:00:00Z"}]`
}

func TestProxyAuthEnforcedOnAllNewEndpoints(t *testing.T) {
	_, ts, mock := newProxyTestServer(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		proxyRespond(w, 500, `{}`)
	}, nil, nil)
	routes := []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodPost, "/agents/register", map[string]string{"session_id": "s1", "role": "main"}},
		{http.MethodPost, "/agents/heartbeat", map[string]string{"session_id": "s1"}},
		{http.MethodPost, "/agents/shutdown", map[string]string{"session_id": "s1"}},
		{http.MethodPost, "/tasks", map[string]string{"title": "x"}},
		{http.MethodGet, "/tasks", nil},
		{http.MethodGet, "/tasks/7", nil},
		{http.MethodPatch, "/tasks/7", map[string]string{"title": "y"}},
		{http.MethodPost, "/tasks/7/dependencies", map[string]any{"depends_on_task_id": 9}},
		{http.MethodGet, "/tasks/7/dependencies", nil},
		{http.MethodGet, "/workspace", nil},
		{http.MethodGet, "/plans", nil},
		{http.MethodGet, "/plans/3", nil},
		{http.MethodGet, "/inbox", nil},
		{http.MethodGet, "/inbox/4", nil},
		{http.MethodPost, "/questions", map[string]string{"prompt": "q?"}},
		{http.MethodGet, "/questions/7", nil},
		{http.MethodPost, "/questions/7/wait", map[string]any{}},
	}
	for _, route := range routes {
		for _, token := range []string{"", wrongToken} {
			status, raw := doJSON(t, route.method, ts.URL+route.path, token, route.body)
			if status != http.StatusUnauthorized {
				t.Fatalf("%s %s token=%q: status %d body %s, want 401", route.method, route.path, token, status, raw)
			}
		}
	}
	if mock.count() != 0 {
		t.Fatalf("unauthenticated requests reached PostgREST %d times", mock.count())
	}
}

func TestProxyTaskEndpointsAndEvidenceBoundaryOverHTTP(t *testing.T) {
	_, ts, mock := newProxyTestServer(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/rest/v1/tasks":
			proxyRespond(w, 201, taskRowHTTP("pending"))
		case r.Method == http.MethodGet && r.URL.Path == "/rest/v1/tasks":
			proxyRespond(w, 200, taskRowHTTP("ready"))
		case r.Method == http.MethodPatch && r.URL.Path == "/rest/v1/tasks":
			proxyRespond(w, 200, taskRowHTTP("in_progress"))
		case r.URL.Path == "/rest/v1/events":
			proxyRespond(w, 201, ``)
		default:
			proxyRespond(w, 404, `{}`)
		}
	}, nil, nil)

	status, raw := doJSON(t, http.MethodPost, ts.URL+"/tasks", fakeToken, map[string]any{
		"title":           "Ship it",
		"evidence_ref_id": "ev-1",
	})
	if status != http.StatusCreated {
		t.Fatalf("create task: status %d body %s", status, raw)
	}
	status, raw = doJSON(t, http.MethodPatch, ts.URL+"/tasks/7", fakeToken, map[string]string{"state": "in_progress"})
	if status != http.StatusOK {
		t.Fatalf("update task: status %d body %s", status, raw)
	}
	status, raw = doJSON(t, http.MethodGet, ts.URL+"/tasks/7", fakeToken, nil)
	if status != http.StatusOK {
		t.Fatalf("get task: status %d body %s", status, raw)
	}
	// Invalid transition over HTTP: pending mock row cannot jump... the
	// mock GET returns ready, and ready -> done is illegal.
	status, raw = doJSON(t, http.MethodPatch, ts.URL+"/tasks/7", fakeToken, map[string]string{"state": "done"})
	if status != http.StatusConflict {
		t.Fatalf("invalid transition: status %d body %s, want 409", status, raw)
	}

	writesBefore := mock.writes()
	// Body-shaped evidence field: unknown field rejected by strict decode.
	status, raw = doJSON(t, http.MethodPost, ts.URL+"/tasks", fakeToken, map[string]any{
		"title": "x", "evidence_body": "full transcript text that must never persist",
	})
	if status != http.StatusBadRequest {
		t.Fatalf("evidence_body create: status %d body %s, want 400", status, raw)
	}
	// Oversize evidence link rejected in validation.
	status, raw = doJSON(t, http.MethodPatch, ts.URL+"/tasks/7", fakeToken, map[string]any{
		"evidence_link": "https://example.invalid/" + strings.Repeat("a", 2100),
	})
	if status != http.StatusBadRequest {
		t.Fatalf("oversize evidence: status %d body %s, want 400", status, raw)
	}
	if mock.writes() != writesBefore {
		t.Fatalf("rejected evidence issued writes: before=%d after=%d", writesBefore, mock.writes())
	}
}

func TestProxyAgentRegisterSharesSessionRegistry(t *testing.T) {
	srv, ts, _ := newProxyTestServer(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/rest/v1/agents":
			proxyRespond(w, 201, `[{"id":11,"workspace_id":"ws-1","agent_id":"sess-1","role":"main","session_id":"sess-1","status":"online","last_heartbeat_at":"2026-12-20T10:00:00Z","created_at":"2026-12-20T09:00:00Z","updated_at":"2026-12-20T09:00:00Z"}]`)
		case r.Method == http.MethodPatch && r.URL.Path == "/rest/v1/agents":
			proxyRespond(w, 200, `[{"id":11,"workspace_id":"ws-1","agent_id":"sess-1","role":"main","session_id":"sess-1","status":"attention_needed","last_heartbeat_at":"2026-12-20T10:00:00Z","created_at":"2026-12-20T09:00:00Z","updated_at":"2026-12-20T10:00:00Z"}]`)
		case r.URL.Path == "/rest/v1/events":
			proxyRespond(w, 201, ``)
		default:
			proxyRespond(w, 404, `{}`)
		}
	}, nil, nil)

	status, raw := doJSON(t, http.MethodPost, ts.URL+"/agents/register", fakeToken, map[string]string{
		"session_id": "sess-1", "role": "main",
	})
	if status != http.StatusOK {
		t.Fatalf("register agent: status %d body %s", status, raw)
	}
	if !srv.Sessions().IsMain("sess-1") {
		t.Fatal("proxy register must make the session the eligible main")
	}
	status, raw = doJSON(t, http.MethodPost, ts.URL+"/agents/shutdown", fakeToken, map[string]string{
		"session_id": "sess-1",
	})
	if status != http.StatusOK {
		t.Fatalf("shutdown agent: status %d body %s", status, raw)
	}
	if srv.Sessions().IsMain("sess-1") {
		t.Fatal("proxy shutdown must drop local main eligibility")
	}
}

func TestProxyUpstreamFailureRedacted(t *testing.T) {
	var logBuf bytes.Buffer
	logger := logging.New(&logBuf, slog.LevelInfo, fakeUpstreamSecret, fakeProxyAPIKey, fakeToken)
	redactor := logging.NewRedactor(fakeUpstreamSecret, fakeProxyAPIKey)
	_, ts, _ := newProxyTestServer(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		// Upstream 401 echoing a secret-shaped string: must surface as a
		// generic 502 with no secret in the body or the logs.
		proxyRespond(w, http.StatusUnauthorized, `{"message":"denied `+fakeUpstreamSecret+` key `+fakeProxyAPIKey+`"}`)
	}, logger, redactor)

	status, raw := doJSON(t, http.MethodGet, ts.URL+"/tasks/7", fakeToken, nil)
	if status != http.StatusBadGateway {
		t.Fatalf("status %d body %s, want 502", status, raw)
	}
	for _, secret := range []string{fakeUpstreamSecret, fakeProxyAPIKey, fakeToken} {
		if strings.Contains(string(raw), secret) {
			t.Fatalf("response leaked a secret: %s", raw)
		}
		if strings.Contains(logBuf.String(), secret) {
			t.Fatalf("logs leaked a secret:\n%s", logBuf.String())
		}
	}
	var body map[string]any
	if err := json.Unmarshal(raw, &body); err != nil || body["error"] != "upstream request failed" {
		t.Fatalf("body = %s err=%v", raw, err)
	}
}

func TestProxyRoutesAbsentWhenNotConfigured(t *testing.T) {
	_, ts := newTestServer(t, newTestQueue(t), transport.Config{})
	status, _ := doJSON(t, http.MethodGet, ts.URL+"/tasks/7", fakeToken, nil)
	if status != http.StatusNotFound {
		t.Fatalf("status %d, want 404 when proxy not configured", status)
	}
}

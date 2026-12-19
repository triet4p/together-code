package proxy_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"togethercode/daemon/internal/postgrest"
	"togethercode/daemon/internal/proxy"
)

const fakeAPIKey = "sb_publishable_FAKEKEY-for-proxy-tests"

type recorded struct {
	method string
	path   string
	query  string
	header http.Header
	body   []byte
}

type mockPostgrest struct {
	mu       sync.Mutex
	reqs     []recorded
	handler  func(w http.ResponseWriter, r *http.Request, body []byte)
	eventSeq int
}

func (m *mockPostgrest) serveHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	m.mu.Lock()
	m.reqs = append(m.reqs, recorded{
		method: r.Method, path: r.URL.Path, query: r.URL.RawQuery,
		header: r.Header.Clone(), body: append([]byte(nil), body...),
	})
	m.mu.Unlock()
	m.handler(w, r, body)
}

func (m *mockPostgrest) requests() []recorded {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]recorded(nil), m.reqs...)
}

// writes returns only non-GET requests (the mutation evidence a
// rejected operation must never produce).
func (m *mockPostgrest) writes() []recorded {
	var out []recorded
	for _, r := range m.requests() {
		if r.method != http.MethodGet {
			out = append(out, r)
		}
	}
	return out
}

func (m *mockPostgrest) countPath(path string) int {
	n := 0
	for _, r := range m.requests() {
		if r.path == path {
			n++
		}
	}
	return n
}

func respond(w http.ResponseWriter, status int, body string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write([]byte(body))
}

func newService(t *testing.T, handler func(w http.ResponseWriter, r *http.Request, body []byte)) (*proxy.Service, *mockPostgrest) {
	t.Helper()
	mock := &mockPostgrest{handler: handler}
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
	svc, err := proxy.New(proxy.Config{
		Store:       client,
		WorkspaceID: "ws-1",
		Now:         func() time.Time { return time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC) },
		NewEventID: func() string {
			mock.eventSeq++
			return fmt.Sprintf("evt-%d", mock.eventSeq)
		},
	})
	if err != nil {
		t.Fatalf("proxy.New: %v", err)
	}
	return svc, mock
}

func strPtr(s string) *string { return &s }

func taskJSON(id int64, state string) string {
	return fmt.Sprintf(`[{"id":%d,"workspace_id":"ws-1","plan_id":null,"title":"Task %d","state":%q,`+
		`"assignee_agent_id":null,"blocked_reason":null,"blocked_next_action":null,`+
		`"evidence_link":null,"evidence_ref_id":null,"evidence_digest":null,`+
		`"created_at":"2026-12-20T09:00:00Z","updated_at":"2026-12-20T09:00:00Z"}]`, id, id, state)
}

func blockedTaskJSON(id int64) string {
	return fmt.Sprintf(`[{"id":%d,"workspace_id":"ws-1","plan_id":null,"title":"Task %d","state":"blocked",`+
		`"assignee_agent_id":null,"blocked_reason":"waiting on vendor","blocked_next_action":"ping vendor tomorrow",`+
		`"evidence_link":null,"evidence_ref_id":null,"evidence_digest":null,`+
		`"created_at":"2026-12-20T09:00:00Z","updated_at":"2026-12-20T09:00:00Z"}]`, id, id)
}

func agentJSON(agentID, sessionID, role, status string) string {
	return fmt.Sprintf(`[{"id":11,"workspace_id":"ws-1","agent_id":%q,"role":%q,"session_id":%q,"status":%q,`+
		`"last_heartbeat_at":"2026-12-20T10:00:00Z","created_at":"2026-12-20T09:00:00Z","updated_at":"2026-12-20T10:00:00Z"}]`,
		agentID, role, sessionID, status)
}

func decodeBody(t *testing.T, raw []byte) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("decode body %q: %v", string(raw), err)
	}
	return m
}

// eventRequests returns the decoded events-table inserts.
func eventRequests(t *testing.T, mock *mockPostgrest) []map[string]any {
	t.Helper()
	var out []map[string]any
	for _, r := range mock.requests() {
		if r.path == "/rest/v1/events" && r.method == http.MethodPost {
			out = append(out, decodeBody(t, r.body))
		}
	}
	return out
}

func TestRegisterHeartbeatShutdownAgents(t *testing.T) {
	svc, mock := newService(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/rest/v1/agents":
			var in map[string]any
			_ = json.Unmarshal(body, &in)
			respond(w, 201, agentJSON(in["agent_id"].(string), in["session_id"].(string), in["role"].(string), "online"))
		case r.Method == http.MethodPatch && r.URL.Path == "/rest/v1/agents":
			var in map[string]any
			_ = json.Unmarshal(body, &in)
			respond(w, 200, agentJSON("agent-1", "sess-1", "main", in["status"].(string)))
		case r.URL.Path == "/rest/v1/events":
			respond(w, 201, ``)
		default:
			respond(w, 404, `{"message":"unexpected"}`)
		}
	})
	ctx := context.Background()
	// Register without agent_id: defaults to the session id.
	row, err := svc.RegisterAgent(ctx, proxy.RegisterAgentInput{SessionID: "sess-1", Role: "main"})
	if err != nil {
		t.Fatalf("RegisterAgent: %v", err)
	}
	if row.AgentID != "sess-1" || row.Status != "online" {
		t.Fatalf("registered row: %+v", row)
	}
	hb, err := svc.HeartbeatAgent(ctx, proxy.HeartbeatAgentInput{AgentID: "sess-1", SessionID: "sess-1"})
	if err != nil {
		t.Fatalf("HeartbeatAgent: %v", err)
	}
	if hb.Status != "online" {
		t.Fatalf("heartbeat row status %q", hb.Status)
	}
	sd, err := svc.ShutdownAgent(ctx, proxy.ShutdownAgentInput{AgentID: "sess-1", SessionID: "sess-1"})
	if err != nil {
		t.Fatalf("ShutdownAgent: %v", err)
	}
	if sd.Status != postgrest.AgentStatusAttentionNeeded {
		t.Fatalf("shutdown status %q, want attention_needed", sd.Status)
	}
	// Wire evidence: register body defaults agent_id to session, carries
	// credentials in headers only, and no task write ever happened.
	reqs := mock.requests()
	if len(reqs) == 0 || reqs[0].header.Get("apikey") != fakeAPIKey {
		t.Fatalf("first request headers: %+v", reqs)
	}
	regBody := decodeBody(t, reqs[0].body)
	if regBody["agent_id"] != "sess-1" || regBody["workspace_id"] != "ws-1" || regBody["status"] != "online" {
		t.Fatalf("register body: %v", regBody)
	}
	if mock.countPath("/rest/v1/tasks") != 0 {
		t.Fatalf("agent lifecycle must never write tasks; requests: %+v", mock.requests())
	}
	events := eventRequests(t, mock)
	if len(events) != 3 {
		t.Fatalf("audit events = %d, want 3", len(events))
	}
	wantKinds := []string{"agent.registered", "agent.heartbeat", "agent.shutdown"}
	for i, ev := range events {
		if ev["kind"] != wantKinds[i] {
			t.Fatalf("event %d kind = %v, want %s", i, ev["kind"], wantKinds[i])
		}
	}
}

func TestHeartbeatUnknownAgentNotFoundAndNoAudit(t *testing.T) {
	svc, mock := newService(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		respond(w, 200, `[]`)
	})
	_, err := svc.HeartbeatAgent(context.Background(), proxy.HeartbeatAgentInput{AgentID: "ghost", SessionID: "sess-9"})
	if err == nil {
		t.Fatal("expected not-found error")
	}
	if mock.countPath("/rest/v1/events") != 0 {
		t.Fatalf("failed heartbeat must not audit; requests: %+v", mock.requests())
	}
}

func TestRegisterAgentRejectsCrossWorkspaceAndBadRoleNoWrites(t *testing.T) {
	svc, mock := newService(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		respond(w, 500, `{}`)
	})
	ctx := context.Background()
	if _, err := svc.RegisterAgent(ctx, proxy.RegisterAgentInput{WorkspaceID: "ws-other", SessionID: "s1", Role: "main"}); err == nil {
		t.Fatal("cross-workspace register must fail")
	}
	if _, err := svc.RegisterAgent(ctx, proxy.RegisterAgentInput{SessionID: "s1", Role: "owner"}); err == nil {
		t.Fatal("bad role must fail")
	}
	if _, err := svc.ShutdownAgent(ctx, proxy.ShutdownAgentInput{AgentID: "a1", Status: "online"}); err == nil {
		t.Fatal("shutdown to online must fail")
	}
	if len(mock.requests()) != 0 {
		t.Fatalf("validation failures issued requests: %+v", mock.requests())
	}
}

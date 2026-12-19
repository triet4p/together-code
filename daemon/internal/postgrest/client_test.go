package postgrest

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"togethercode/daemon/internal/logging"
)

const (
	fakeAPIKey    = "sb_publishable_FAKEKEY-for-tests-only"
	fakeScopedTok = "scoped-fake-token-for-tests"
)

type captured struct {
	method string
	path   string
	query  string
	header http.Header
	body   []byte
}

func testClient(t *testing.T, base string, scoped bool, mutate func(*Config)) *Client {
	t.Helper()
	cfg := Config{
		BaseURL:  base,
		APIKey:   fakeAPIKey,
		Redactor: logging.NewRedactor(fakeAPIKey, fakeScopedTok),
		Retry:    RetryConfig{MaxAttempts: 3, BaseDelay: 200 * time.Millisecond, MaxDelay: time.Second, RandFloat: func() float64 { return 0 }, Sleep: func(context.Context, time.Duration) error { return nil }},
	}
	if scoped {
		cfg.AccessToken = fakeScopedTok
	}
	if mutate != nil {
		mutate(&cfg)
	}
	c, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestUpsertWorkspaceRequestShapeWithScopedToken(t *testing.T) {
	var got captured
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got.method, got.path, got.query, got.header = r.Method, r.URL.Path, r.URL.RawQuery, r.Header.Clone()
		got.body, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusCreated)
	}))
	defer srv.Close()

	c := testClient(t, srv.URL, true, nil)
	err := c.UpsertWorkspace(context.Background(), WorkspaceUpsert{ID: "ws-1", DisplayName: "Folder One"})
	if err != nil {
		t.Fatal(err)
	}
	if got.method != http.MethodPost || got.path != "/rest/v1/workspaces" {
		t.Fatalf("request = %s %s", got.method, got.path)
	}
	if got.query != "on_conflict=id" {
		t.Fatalf("query = %q", got.query)
	}
	if got.header.Get("apikey") != fakeAPIKey {
		t.Fatal("apikey header mismatch")
	}
	if got.header.Get("Authorization") != "Bearer "+fakeScopedTok {
		t.Fatal("Authorization header is not the scoped bearer token")
	}
	if got.header.Get("Prefer") != "resolution=merge-duplicates,return=minimal" {
		t.Fatalf("Prefer = %q", got.header.Get("Prefer"))
	}
	var body map[string]string
	if err := json.Unmarshal(got.body, &body); err != nil {
		t.Fatal(err)
	}
	if body["id"] != "ws-1" || body["display_name"] != "Folder One" {
		t.Fatalf("body = %v", body)
	}
}

func TestUpsertAgentBodyAndBearerFallback(t *testing.T) {
	var got captured
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got.method, got.path, got.query, got.header = r.Method, r.URL.Path, r.URL.RawQuery, r.Header.Clone()
		got.body, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()

	c := testClient(t, srv.URL, false, nil) // no scoped token: bearer falls back to API key
	at := time.Date(2026, 12, 20, 10, 30, 0, 0, time.UTC)
	err := c.UpsertAgent(context.Background(), AgentUpsert{
		WorkspaceID: "ws-1", AgentID: "agent-main", Role: "main",
		SessionID: "sess-1", Status: AgentStatusOnline, LastHeartbeatAt: at,
	})
	if err != nil {
		t.Fatal(err)
	}
	if got.path != "/rest/v1/agents" || got.query != "on_conflict=workspace_id,agent_id" {
		t.Fatalf("path/query = %s?%s", got.path, got.query)
	}
	if got.header.Get("Authorization") != "Bearer "+fakeAPIKey {
		t.Fatal("Authorization should fall back to the API key without a scoped token")
	}
	var body map[string]any
	if err := json.Unmarshal(got.body, &body); err != nil {
		t.Fatal(err)
	}
	want := map[string]any{
		"workspace_id": "ws-1", "agent_id": "agent-main", "role": "main",
		"session_id": "sess-1", "status": "online",
		"last_heartbeat_at": "2026-12-20T10:30:00Z",
	}
	for k, v := range want {
		if body[k] != v {
			t.Fatalf("body[%q] = %v, want %v (body %v)", k, body[k], v, body)
		}
	}
}

func TestUnauthorizedNotRetriedAndSecretRedactedFromError(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusUnauthorized)
		// Even a hostile echo of the credential must not survive into the error.
		_, _ = w.Write([]byte(`{"message":"denied for ` + fakeAPIKey + ` / ` + fakeScopedTok + `"}`))
	}))
	defer srv.Close()

	c := testClient(t, srv.URL, true, nil)
	err := c.UpsertWorkspace(context.Background(), WorkspaceUpsert{ID: "ws-1", DisplayName: "One"})
	if err == nil {
		t.Fatal("401 unexpectedly succeeded")
	}
	if !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("err = %v, want ErrUnauthorized", err)
	}
	if strings.Contains(err.Error(), fakeAPIKey) || strings.Contains(err.Error(), fakeScopedTok) {
		t.Fatalf("error leaks a credential: %v", err)
	}
	if calls.Load() != 1 {
		t.Fatalf("401 retried: calls = %d, want 1", calls.Load())
	}
}

func TestTransient5xxRetriedThenSucceeds(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) < 3 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusCreated)
	}))
	defer srv.Close()

	var sleeps []time.Duration
	var mu sync.Mutex
	c := testClient(t, srv.URL, false, func(cfg *Config) {
		cfg.Retry.Sleep = func(_ context.Context, d time.Duration) error {
			mu.Lock()
			sleeps = append(sleeps, d)
			mu.Unlock()
			return nil
		}
	})
	if err := c.UpsertWorkspace(context.Background(), WorkspaceUpsert{ID: "ws-1", DisplayName: "One"}); err != nil {
		t.Fatal(err)
	}
	if calls.Load() != 3 {
		t.Fatalf("calls = %d, want 3 (2 transient + success)", calls.Load())
	}
	mu.Lock()
	defer mu.Unlock()
	// Equal jitter with randFloat 0: half of 200ms, then half of 400ms.
	if len(sleeps) != 2 || sleeps[0] != 100*time.Millisecond || sleeps[1] != 200*time.Millisecond {
		t.Fatalf("backoff sleeps = %v, want [100ms 200ms]", sleeps)
	}
}

type failingTransport struct{ calls atomic.Int32 }

func (f *failingTransport) RoundTrip(_ *http.Request) (*http.Response, error) {
	f.calls.Add(1)
	return nil, errors.New("dial tcp: connection refused")
}

func TestTransportFailureRetriesAndIsTyped(t *testing.T) {
	ft := &failingTransport{}
	c := testClient(t, "http://127.0.0.1:1", false, func(cfg *Config) {
		cfg.HTTPClient = &http.Client{Transport: ft}
		cfg.Retry.MaxAttempts = 3
	})
	err := c.UpsertWorkspace(context.Background(), WorkspaceUpsert{ID: "ws-1", DisplayName: "One"})
	if err == nil {
		t.Fatal("transport failure unexpectedly succeeded")
	}
	if !errors.Is(err, ErrTransport) {
		t.Fatalf("err = %v, want ErrTransport", err)
	}
	if ft.calls.Load() != 3 {
		t.Fatalf("transport attempts = %d, want MaxAttempts 3", ft.calls.Load())
	}
}

func TestValidationMakesNoRequest(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusCreated)
	}))
	defer srv.Close()
	c := testClient(t, srv.URL, false, nil)

	if err := c.UpsertWorkspace(context.Background(), WorkspaceUpsert{ID: "", DisplayName: "x"}); err == nil {
		t.Fatal("empty workspace id accepted")
	}
	if err := c.UpsertAgent(context.Background(), AgentUpsert{
		WorkspaceID: "ws-1", AgentID: "a", Role: "main", Status: "done",
	}); err == nil {
		t.Fatal("unknown agent status accepted")
	}
	if err := c.UpsertAgent(context.Background(), AgentUpsert{
		WorkspaceID: "ws-1", AgentID: "a", Role: "root", Status: AgentStatusOnline,
	}); err == nil {
		t.Fatal("unknown agent role accepted")
	}
	if calls.Load() != 0 {
		t.Fatalf("validation failures issued %d requests, want 0", calls.Load())
	}
}

func TestNoSecretInLogs(t *testing.T) {
	var buf strings.Builder
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer srv.Close()
	c := testClient(t, srv.URL, true, func(cfg *Config) {
		cfg.Logger = logging.New(&buf, slog.LevelDebug, fakeAPIKey, fakeScopedTok)
		cfg.Retry.MaxAttempts = 2
	})
	_ = c.UpsertWorkspace(context.Background(), WorkspaceUpsert{ID: "ws-1", DisplayName: "One"})
	out := buf.String()
	if out == "" {
		t.Fatal("expected retry log lines")
	}
	if strings.Contains(out, fakeAPIKey) || strings.Contains(out, fakeScopedTok) {
		t.Fatalf("logs leak a credential:\n%s", out)
	}
}

func TestConfigValidationNamesFieldsWithoutValues(t *testing.T) {
	if _, err := New(Config{APIKey: fakeAPIKey}); err == nil || strings.Contains(err.Error(), fakeAPIKey) {
		t.Fatalf("missing base URL err = %v", err)
	}
	if _, err := New(Config{BaseURL: "https://example.supabase.co"}); err == nil {
		t.Fatal("missing API key accepted")
	}
}

func TestBackoffDelayCapsAndJitters(t *testing.T) {
	zero := func() float64 { return 0 }
	if d := BackoffDelay(0, 200*time.Millisecond, time.Second, zero); d != 100*time.Millisecond {
		t.Fatalf("attempt0 = %v, want 100ms", d)
	}
	if d := BackoffDelay(10, 200*time.Millisecond, time.Second, zero); d != 500*time.Millisecond {
		t.Fatalf("capped attempt = %v, want 500ms (half of cap)", d)
	}
	half := func() float64 { return 0.5 }
	if d := BackoffDelay(0, 200*time.Millisecond, time.Second, half); d != 150*time.Millisecond {
		t.Fatalf("jittered attempt0 = %v, want 150ms", d)
	}
}

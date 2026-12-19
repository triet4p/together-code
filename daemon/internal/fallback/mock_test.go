package fallback

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"togethercode/daemon/internal/clock"
	"togethercode/daemon/internal/delivery"
	"togethercode/daemon/internal/postgrest"
	"togethercode/daemon/internal/proxy"
	"togethercode/daemon/internal/realtime"
)

const (
	ts1 = "2026-12-20T10:00:00Z"
	ts2 = "2026-12-20T10:05:00Z"
	ts3 = "2026-12-20T10:10:00Z"
)

// mockPostgrest is a local PostgREST stand-in holding rows per table.
// Changed-rows queries are filtered by the (updated_at, id) cursor in
// the "or" parameter, single-row reads by "id=eq.N"; rows without a
// usable updated_at sort last so mid-batch processing errors occur
// after earlier rows were processed, mirroring a protocol violation
// surfacing mid-batch.
type mockPostgrest struct {
	mu       sync.Mutex
	clk      *clock.Fake
	rows     map[string][]map[string]any
	fail     map[string]bool
	requests []mockRequest
}

type mockRequest struct {
	table string
	query string
	at    time.Time
}

func newMockPostgrest(clk *clock.Fake) *mockPostgrest {
	return &mockPostgrest{
		clk:  clk,
		rows: map[string][]map[string]any{},
		fail: map[string]bool{},
	}
}

var (
	orGTRx = regexp.MustCompile(`updated_at\.gt\.([^,]+)`)
	orEqRx = regexp.MustCompile(`updated_at\.eq\.([^,]+),id\.gt\.(\d+)`)
)

func (m *mockPostgrest) serveHTTP(w http.ResponseWriter, r *http.Request) {
	table := strings.TrimPrefix(r.URL.Path, "/rest/v1/")
	m.mu.Lock()
	defer m.mu.Unlock()
	m.requests = append(m.requests, mockRequest{table: table, query: r.URL.RawQuery, at: m.clk.Now()})
	if m.fail[table] {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"message":"boom"}`))
		return
	}
	q := r.URL.Query()
	ws := strings.TrimPrefix(q.Get("workspace_id"), "eq.")
	var out []map[string]any
	for _, row := range m.rows[table] {
		if ws != "" && rowStringValue(row, "workspace_id") != ws {
			continue
		}
		out = append(out, row)
	}
	if idq := q.Get("id"); strings.HasPrefix(idq, "eq.") {
		want := strings.TrimPrefix(idq, "eq.")
		filtered := out[:0]
		for _, row := range out {
			if renderValue(row["id"]) == want {
				filtered = append(filtered, row)
			}
		}
		out = filtered
	} else if orf := q.Get("or"); orf != "" {
		gt := orGTRx.FindStringSubmatch(orf)
		eq := orEqRx.FindStringSubmatch(orf)
		if gt != nil && eq != nil {
			ts, _ := time.Parse(time.RFC3339Nano, gt[1])
			eqTS, _ := time.Parse(time.RFC3339Nano, eq[1])
			eqID, _ := strconv.ParseInt(eq[2], 10, 64)
			filtered := out[:0]
			for _, row := range out {
				rt := rowTimeValue(row)
				rid := rowIDValue(row)
				if rt.After(ts) || (rt.Equal(eqTS) && rid > eqID) {
					filtered = append(filtered, row)
				}
			}
			out = filtered
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		ti, tj := rowTimeValue(out[i]), rowTimeValue(out[j])
		if ti.IsZero() != tj.IsZero() {
			return !ti.IsZero() // zero-time (malformed) rows sort last
		}
		if !ti.Equal(tj) {
			return ti.Before(tj)
		}
		return rowIDValue(out[i]) < rowIDValue(out[j])
	})
	if lim, err := strconv.Atoi(q.Get("limit")); err == nil && lim > 0 && len(out) > lim {
		out = out[:lim]
	}
	if out == nil {
		out = []map[string]any{}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(out)
}

func (m *mockPostgrest) addRow(table string, row map[string]any) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.rows[table] = append(m.rows[table], row)
}

func (m *mockPostgrest) setFail(table string, fail bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.fail[table] = fail
}

func (m *mockPostgrest) updateRow(table string, id int64, mutate func(map[string]any)) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, row := range m.rows[table] {
		if rowIDValue(row) == id {
			mutate(row)
			return
		}
	}
}

func (m *mockPostgrest) count(table string) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	n := 0
	for _, req := range m.requests {
		if req.table == table {
			n++
		}
	}
	return n
}

func (m *mockPostgrest) clearRequests() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.requests = nil
}

func (m *mockPostgrest) snapshot() []mockRequest {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]mockRequest(nil), m.requests...)
}

func rowStringValue(row map[string]any, key string) string {
	if s, ok := row[key].(string); ok {
		return s
	}
	return ""
}

func rowTimeValue(row map[string]any) time.Time {
	t, _ := time.Parse(time.RFC3339Nano, rowStringValue(row, "updated_at"))
	return t
}

func rowIDValue(row map[string]any) int64 {
	switch v := row["id"].(type) {
	case json.Number:
		n, _ := v.Int64()
		return n
	case float64:
		return int64(v)
	case string:
		n, _ := strconv.ParseInt(v, 10, 64)
		return n
	}
	return 0
}

func renderValue(v any) string {
	switch t := v.(type) {
	case json.Number:
		return t.String()
	case float64:
		return strconv.FormatInt(int64(t), 10)
	case string:
		return t
	}
	return fmt.Sprintf("%v", v)
}

func numID(id int64) json.Number { return json.Number(strconv.FormatInt(id, 10)) }

func inboxRow(id int64, status, dedupKey, created, updated string) map[string]any {
	return map[string]any{
		"id": numID(id), "workspace_id": "ws-1", "target_agent_id": "main-1",
		"message": "hello", "dedup_key": dedupKey, "status": status,
		"created_at": created, "updated_at": updated,
	}
}

func questionRow(id int64, status string, answer *string, created, updated string) map[string]any {
	var answeredAt any
	if status == "answered" {
		answeredAt = updated
	}
	var ans any
	if answer != nil {
		ans = *answer
	}
	return map[string]any{
		"id": numID(id), "workspace_id": "ws-1", "asking_agent_id": "main-1",
		"session_id": "sess-1", "prompt": "which one?", "status": status,
		"answer": ans, "timeout_at": nil, "answered_at": answeredAt,
		"created_at": created, "updated_at": updated,
	}
}

func eventRow(id int64, eventID, kind, created, updated string) map[string]any {
	return map[string]any{
		"id": numID(id), "workspace_id": "ws-1", "event_id": eventID, "kind": kind,
		"payload": map[string]any{"state": "ready"}, "created_at": created, "updated_at": updated,
	}
}

func agentRow(id int64, created, updated string) map[string]any {
	return map[string]any{
		"id": numID(id), "workspace_id": "ws-1", "agent_id": "main-1", "role": "main",
		"session_id": "sess-1", "status": "online", "created_at": created, "updated_at": updated,
	}
}

func taskRow(id int64, created, updated string) map[string]any {
	return map[string]any{
		"id": numID(id), "workspace_id": "ws-1", "title": "ship it", "state": "ready",
		"assignee_agent_id": "main-1", "created_at": created, "updated_at": updated,
	}
}

type harness struct {
	clk    *clock.Fake
	mock   *mockPostgrest
	server *httptest.Server
	client *postgrest.Client
	queue  *delivery.Queue
	poller *Poller
	state  atomic.Value // string
}

func (h *harness) newPoller(t *testing.T, mutate func(*Config)) *Poller {
	t.Helper()
	cfg := Config{
		Fetcher:     h.client,
		Queue:       h.queue,
		WorkspaceID: "ws-1",
		CursorPath:  filepath.Join(t.TempDir(), "fallback-cursor.json"),
		Clock:       h.clk,
		StateFunc:   func() string { return h.state.Load().(string) },
		RandFloat:   func() float64 { return 0.5 },
	}
	if mutate != nil {
		mutate(&cfg)
	}
	p, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func (h *harness) newProxyService(t *testing.T) *proxy.Service {
	t.Helper()
	svc, err := proxy.New(proxy.Config{Store: h.client, WorkspaceID: "ws-1", Clock: h.clk})
	if err != nil {
		t.Fatal(err)
	}
	return svc
}

func newHarness(t *testing.T, fk *clock.Fake, mutate func(*Config)) *harness {
	t.Helper()
	h := &harness{clk: fk, mock: newMockPostgrest(fk)}
	h.state.Store(realtime.StateDown)
	h.server = httptest.NewServer(http.HandlerFunc(h.mock.serveHTTP))
	t.Cleanup(h.server.Close)
	client, err := postgrest.New(postgrest.Config{
		BaseURL:    h.server.URL,
		APIKey:     "fake-key-for-tests",
		HTTPClient: &http.Client{Transport: &http.Transport{DisableKeepAlives: true}},
		Retry: postgrest.RetryConfig{
			MaxAttempts: 1, BaseDelay: time.Millisecond, MaxDelay: 5 * time.Millisecond,
			RandFloat: func() float64 { return 0 },
			Sleep:     func(context.Context, time.Duration) error { return nil },
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	h.client = client
	q, err := delivery.New(delivery.Config{Clock: fk})
	if err != nil {
		t.Fatal(err)
	}
	h.queue = q
	h.poller = h.newPoller(t, mutate)
	return h
}

func waitFor(t *testing.T, what string, cond func() bool) {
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

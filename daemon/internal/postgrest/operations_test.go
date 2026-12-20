package postgrest

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

const taskRowJSON = `[{"id":7,"workspace_id":"ws-1","plan_id":3,"title":"Write docs","state":"ready","assignee_agent_id":"agent-1","blocked_reason":null,"blocked_next_action":null,"evidence_link":null,"evidence_ref_id":"ev-1","evidence_digest":null,"created_at":"2026-12-20T00:00:00Z","updated_at":"2026-12-20T00:01:00Z"}]`

func TestGetTaskRequestShapeAndHeaders(t *testing.T) {
	var got captured
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got.method, got.path, got.query, got.header = r.Method, r.URL.Path, r.URL.RawQuery, r.Header.Clone()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(taskRowJSON))
	}))
	defer srv.Close()
	c := testClient(t, srv.URL, true, nil)
	row, err := c.GetTask(context.Background(), "ws-1", 7)
	if err != nil {
		t.Fatalf("GetTask: %v", err)
	}
	if row.ID != 7 || row.State != "ready" || row.AssigneeAgentID == nil || *row.AssigneeAgentID != "agent-1" {
		t.Fatalf("decoded row: %+v", row)
	}
	if got.method != http.MethodGet || got.path != "/rest/v1/tasks" {
		t.Fatalf("request: %s %s", got.method, got.path)
	}
	for _, want := range []string{"workspace_id=eq.ws-1", "id=eq.7", "limit=1"} {
		if !strings.Contains(got.query, want) {
			t.Fatalf("query %q missing %q", got.query, want)
		}
	}
	if got.header.Get("apikey") != fakeAPIKey || got.header.Get("Authorization") != "Bearer "+fakeScopedTok {
		t.Fatalf("credential headers wrong: apikey=%q auth=%q", got.header.Get("apikey"), got.header.Get("Authorization"))
	}
}

func TestGetTaskEmptyIsNotFound(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`[]`))
	}))
	defer srv.Close()
	c := testClient(t, srv.URL, false, nil)
	_, err := c.GetTask(context.Background(), "ws-1", 99)
	if !errors.Is(err, ErrNotFound) {
		t.Fatalf("err = %v, want ErrNotFound", err)
	}
}

func TestPatchTaskExpectedStateGuardAndColumns(t *testing.T) {
	var got captured
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got.method, got.path, got.query, got.header = r.Method, r.URL.Path, r.URL.RawQuery, r.Header.Clone()
		got.body, _ = io.ReadAll(r.Body)
		_, _ = w.Write([]byte(taskRowJSON))
	}))
	defer srv.Close()
	c := testClient(t, srv.URL, false, nil)
	row, err := c.PatchTask(context.Background(), "ws-1", 7, "pending", map[string]any{
		"state":          "ready",
		"evidence_link":  "https://example.invalid/e/1",
		"blocked_reason": nil,
	})
	if err != nil {
		t.Fatalf("PatchTask: %v", err)
	}
	if row.ID != 7 {
		t.Fatalf("row id %d", row.ID)
	}
	if got.method != http.MethodPatch || got.path != "/rest/v1/tasks" {
		t.Fatalf("request: %s %s", got.method, got.path)
	}
	if !strings.Contains(got.query, "state=eq.pending") {
		t.Fatalf("query %q missing expected-state guard", got.query)
	}
	if got.header.Get("Prefer") != "return=representation" {
		t.Fatalf("Prefer = %q", got.header.Get("Prefer"))
	}
	var body map[string]any
	if err := json.Unmarshal(got.body, &body); err != nil {
		t.Fatalf("body: %v", err)
	}
	if body["state"] != "ready" || body["blocked_reason"] != nil {
		t.Fatalf("patch body: %v", body)
	}
	if _, ok := body["evidence_body"]; ok {
		t.Fatalf("body leaked a non-column field: %v", body)
	}
}

func TestPatchTaskRejectsNonWhitelistedColumnWithoutRequest(t *testing.T) {
	calls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
	}))
	defer srv.Close()
	c := testClient(t, srv.URL, false, nil)
	_, err := c.PatchTask(context.Background(), "ws-1", 7, "", map[string]any{"transcript": "full body text"})
	if err == nil {
		t.Fatal("expected whitelist rejection")
	}
	if calls != 0 {
		t.Fatalf("server called %d times, want 0", calls)
	}
}

func TestInsertTaskAndAppendEventBodies(t *testing.T) {
	var inserts []captured
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var capd captured
		capd.method, capd.path, capd.header = r.Method, r.URL.Path, r.Header.Clone()
		capd.body, _ = io.ReadAll(r.Body)
		inserts = append(inserts, capd)
		if r.URL.Path == "/rest/v1/tasks" {
			_, _ = w.Write([]byte(taskRowJSON))
		}
	}))
	defer srv.Close()
	c := testClient(t, srv.URL, false, nil)
	ref := "ev-1"
	row, err := c.InsertTask(context.Background(), TaskInsert{
		WorkspaceID: "ws-1", Title: "Write docs", State: "pending", EvidenceRefID: &ref,
	})
	if err != nil {
		t.Fatalf("InsertTask: %v", err)
	}
	if row.ID != 7 {
		t.Fatalf("row id %d", row.ID)
	}
	if err := c.AppendEvent(context.Background(), "ws-1", "evt-1", "task.created", map[string]any{"task_id": int64(7)}); err != nil {
		t.Fatalf("AppendEvent: %v", err)
	}
	if len(inserts) != 2 {
		t.Fatalf("requests = %d, want 2", len(inserts))
	}
	var taskBody map[string]any
	if err := json.Unmarshal(inserts[0].body, &taskBody); err != nil {
		t.Fatal(err)
	}
	if taskBody["evidence_ref_id"] != "ev-1" || taskBody["title"] != "Write docs" {
		t.Fatalf("task insert body: %v", taskBody)
	}
	if _, present := taskBody["evidence_digest"]; present {
		t.Fatalf("nil evidence fields must be omitted on insert: %v", taskBody)
	}
	var evBody struct {
		WorkspaceID string         `json:"workspace_id"`
		EventID     string         `json:"event_id"`
		Kind        string         `json:"kind"`
		Payload     map[string]any `json:"payload"`
	}
	if err := json.Unmarshal(inserts[1].body, &evBody); err != nil {
		t.Fatal(err)
	}
	if evBody.EventID != "evt-1" || evBody.Kind != "task.created" || evBody.Payload["task_id"] == nil {
		t.Fatalf("event insert body: %+v", evBody)
	}
}

func TestRegisterAgentReturningAndPatchAgentNotFound(t *testing.T) {
	agentJSON := `[{"id":11,"workspace_id":"ws-1","agent_id":"agent-1","role":"main","session_id":"sess-1","status":"online","last_heartbeat_at":"2026-12-20T00:00:00Z","created_at":"2026-12-20T00:00:00Z","updated_at":"2026-12-20T00:00:00Z"}]`
	calls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if r.Method == http.MethodPost {
			if r.Header.Get("Prefer") != "resolution=merge-duplicates,return=representation" {
				t.Errorf("Prefer = %q", r.Header.Get("Prefer"))
			}
			_, _ = w.Write([]byte(agentJSON))
			return
		}
		_, _ = w.Write([]byte(`[]`))
	}))
	defer srv.Close()
	c := testClient(t, srv.URL, false, nil)
	row, err := c.RegisterAgent(context.Background(), AgentUpsert{
		WorkspaceID: "ws-1", AgentID: "agent-1", Role: "main", SessionID: "sess-1",
		Status: AgentStatusOnline, LastHeartbeatAt: time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC),
	})
	if err != nil {
		t.Fatalf("RegisterAgent: %v", err)
	}
	if row.ID != 11 || row.AgentID != "agent-1" || row.SessionID == nil || *row.SessionID != "sess-1" {
		t.Fatalf("agent row: %+v", row)
	}
	_, err = c.PatchAgent(context.Background(), "ws-1", "ghost", map[string]any{"status": AgentStatusOffline})
	if !errors.Is(err, ErrNotFound) {
		t.Fatalf("patch unknown agent err = %v, want ErrNotFound", err)
	}
	if calls != 2 {
		t.Fatalf("calls = %d, want 2", calls)
	}
}

func TestInsertQuestionTimeoutAtPreservesSubSecondPrecision(t *testing.T) {
	want := time.Date(2026, 12, 20, 10, 0, 0, 123456789, time.UTC)
	var got captured
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got.method, got.path, got.header = r.Method, r.URL.Path, r.Header.Clone()
		got.body, _ = io.ReadAll(r.Body)
		var in map[string]any
		_ = json.Unmarshal(got.body, &in)
		stored, _ := in["timeout_at"].(string)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[{"id":7,"workspace_id":"ws-1","prompt":"Deploy?","status":"pending","answer":null,"timeout_at":` +
			quoteJSON(stored) + `,"answered_at":null,"created_at":"2026-12-20T09:59:00Z","updated_at":"2026-12-20T09:59:00Z"}]`))
	}))
	defer srv.Close()
	c := testClient(t, srv.URL, false, nil)
	row, err := c.InsertQuestion(context.Background(), QuestionInsert{
		WorkspaceID: "ws-1", Prompt: "Deploy?", TimeoutAt: &want,
	})
	if err != nil {
		t.Fatalf("InsertQuestion: %v", err)
	}
	var body map[string]any
	if err := json.Unmarshal(got.body, &body); err != nil {
		t.Fatalf("body: %v", err)
	}
	if body["timeout_at"] != "2026-12-20T10:00:00.123456789Z" {
		t.Fatalf("timeout_at = %v, want sub-second precision preserved", body["timeout_at"])
	}
	if row.TimeoutAt == nil || !row.TimeoutAt.Equal(want) {
		t.Fatalf("returned timeout_at = %v, want %v", row.TimeoutAt, want)
	}
}

func TestQuestionRowTimeoutAtParsesStoredFormats(t *testing.T) {
	for _, stored := range []string{
		"2026-12-20T10:01:00Z",                // whole-second format stored before the precision fix
		"2026-12-20T10:01:00.5Z",              // sub-second format stored after it
		"2026-12-20T10:01:00.123456789+02:00", // offset form
	} {
		var row QuestionRow
		raw := []byte(`{"id":7,"timeout_at":` + quoteJSON(stored) + `}`)
		if err := json.Unmarshal(raw, &row); err != nil {
			t.Fatalf("stored %q: %v", stored, err)
		}
		if row.TimeoutAt == nil {
			t.Fatalf("stored %q: timeout_at not decoded", stored)
		}
	}
}

func quoteJSON(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

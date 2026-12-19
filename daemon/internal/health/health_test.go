package health

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func testHandler() http.Handler {
	return Handler(State{
		PID:         4242,
		WorkspaceID: "11111111-2222-4333-8444-555555555555",
		StartedAt:   time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC),
		ListenAddr:  "127.0.0.1:18765",
		Components: map[string]string{
			"config":        "ok",
			"identity":      "ok",
			"instance_lock": "ok",
			"http":          "ok",
		},
	})
}

func TestHealthPayload(t *testing.T) {
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/health", nil)
	testHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	var payload Payload
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if !payload.OK || payload.Status != "running" {
		t.Errorf("payload ok/status = %v/%q", payload.OK, payload.Status)
	}
	if payload.PID != 4242 {
		t.Errorf("pid = %d, want 4242", payload.PID)
	}
	if payload.WorkspaceID != "11111111-2222-4333-8444-555555555555" {
		t.Errorf("workspace_id = %q", payload.WorkspaceID)
	}
	if payload.Components["instance_lock"] != "ok" {
		t.Errorf("components = %v", payload.Components)
	}
	if payload.StartedAt != "2026-01-02T03:04:05Z" {
		t.Errorf("started_at = %q", payload.StartedAt)
	}
	body := strings.ToLower(rec.Body.String())
	for _, forbidden := range []string{"api_key", "apikey", "token", "secret", "password", "authorization", "postgres://"} {
		if strings.Contains(body, forbidden) {
			t.Errorf("health payload contains forbidden %q: %s", forbidden, rec.Body.String())
		}
	}
}

func TestHealthComponentsFuncMergesLiveStatus(t *testing.T) {
	status := "down"
	h := Handler(State{
		PID:         4242,
		WorkspaceID: "ws-1",
		StartedAt:   time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC),
		ListenAddr:  "127.0.0.1:18765",
		Components:  map[string]string{"config": "ok", "realtime": "stale"},
		ComponentsFunc: func() map[string]string {
			return map[string]string{"realtime": status}
		},
	})
	for _, want := range []string{"down", "healthy"} {
		status = want
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/health", nil))
		var payload Payload
		if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
			t.Fatal(err)
		}
		if payload.Components["realtime"] != want {
			t.Fatalf("realtime component = %q, want %q (live func must win)", payload.Components["realtime"], want)
		}
		if payload.Components["config"] != "ok" {
			t.Fatalf("static components lost: %v", payload.Components)
		}
	}
}

func TestHealthRejectsNonGetAndUnknownPaths(t *testing.T) {
	h := testHandler()
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/health", nil))
	if rec.Code != http.StatusMethodNotAllowed {
		t.Errorf("POST /health status = %d, want 405", rec.Code)
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/nope", nil))
	if rec.Code != http.StatusNotFound {
		t.Errorf("GET /nope status = %d, want 404", rec.Code)
	}
}

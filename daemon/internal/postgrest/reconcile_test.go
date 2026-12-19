package postgrest

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestListChangedCursorQueryShape(t *testing.T) {
	var gotPath, gotQuery string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotQuery = r.URL.Path, r.URL.RawQuery
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`[{"id":7,"workspace_id":"ws-1","updated_at":"2026-12-20T10:00:00Z"}]`))
	}))
	defer srv.Close()

	c := testClient(t, srv.URL, false, nil)
	after := Cursor{UpdatedAt: time.Date(2026, 12, 20, 9, 30, 0, 0, time.UTC), ID: 3}
	rows, err := c.ListChanged(context.Background(), "inbox", "ws-1", after, true, 50)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows = %d, want 1", len(rows))
	}
	if gotPath != "/rest/v1/inbox" {
		t.Fatalf("path = %s", gotPath)
	}
	for _, want := range []string{
		"workspace_id=eq.ws-1",
		"order=updated_at.asc%2Cid.asc",
		"limit=50",
		"updated_at.gt.2026-12-20T09%3A30%3A00Z",
		"updated_at.eq.2026-12-20T09%3A30%3A00Z",
		"id.gt.3",
	} {
		if !strings.Contains(gotQuery, want) {
			t.Fatalf("query %q missing %q", gotQuery, want)
		}
	}
	// Row ids decode as json.Number so large ids keep full precision.
	if _, ok := rows[0]["id"].(interface{ String() string }); !ok {
		t.Fatalf("id type = %T, want json.Number-like", rows[0]["id"])
	}
}

func TestListChangedWithoutCursorAndValidation(t *testing.T) {
	var gotQuery string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotQuery = r.URL.RawQuery
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`[]`))
	}))
	defer srv.Close()

	c := testClient(t, srv.URL, false, nil)
	if _, err := c.ListChanged(context.Background(), "events", "ws-1", Cursor{}, false, 0); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(gotQuery, "or=") {
		t.Fatalf("zero-cursor query must omit the or filter: %q", gotQuery)
	}
	if !strings.Contains(gotQuery, "limit=100") {
		t.Fatalf("default limit missing: %q", gotQuery)
	}
	if _, err := c.ListChanged(context.Background(), "secrets", "ws-1", Cursor{}, false, 1); err == nil {
		t.Fatal("non-allowlisted table accepted")
	}
	if _, err := c.ListChanged(context.Background(), "inbox", "", Cursor{}, false, 1); err == nil {
		t.Fatal("empty workspace accepted")
	}
	if _, err := c.ListChanged(context.Background(), "inbox", "ws-1", Cursor{ID: 1}, true, 1); err == nil {
		t.Fatal("zero-timestamp cursor accepted")
	}
}

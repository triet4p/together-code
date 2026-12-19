package postgrest

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"togethercode/daemon/internal/delivery"
)

func TestPersistAckPatchesInboxRow(t *testing.T) {
	var calls atomic.Int32
	var got captured
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		got.method, got.path, got.query, got.header = r.Method, r.URL.Path, r.URL.RawQuery, r.Header.Clone()
		got.body, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()

	c := testClient(t, srv.URL, true, nil)
	item := delivery.Item{
		EventID:     "inbox:42",
		DedupKey:    "phone-msg-42",
		Kind:        "inbox:insert",
		WorkspaceID: "ws-ack",
	}
	if err := c.PersistAck(context.Background(), item); err != nil {
		t.Fatal(err)
	}
	if calls.Load() != 1 {
		t.Fatalf("mock calls = %d, want 1 PATCH", calls.Load())
	}
	if got.method != http.MethodPatch || got.path != "/rest/v1/inbox" {
		t.Fatalf("request = %s %s, want PATCH /rest/v1/inbox", got.method, got.path)
	}
	q, err := url.ParseQuery(got.query)
	if err != nil {
		t.Fatalf("query %q: %v", got.query, err)
	}
	if q.Get("workspace_id") != "eq.ws-ack" || q.Get("dedup_key") != "eq.phone-msg-42" {
		t.Fatalf("query = %q, want workspace_id and dedup_key scoped filters", got.query)
	}
	var row map[string]any
	if err := json.Unmarshal(got.body, &row); err != nil {
		t.Fatalf("body: %v", err)
	}
	if row["status"] != delivery.StateAcked {
		t.Errorf("body status = %v, want acked", row["status"])
	}
	stamp, _ := row["acked_at"].(string)
	if _, err := time.Parse(time.RFC3339, stamp); stamp == "" || err != nil {
		t.Errorf("body acked_at = %q, want an RFC3339 stamp", stamp)
	}
	if got.header.Get("Authorization") != "Bearer "+fakeScopedTok {
		t.Errorf("Authorization header not the scoped bearer")
	}
	if got.header.Get("apikey") != fakeAPIKey {
		t.Errorf("apikey header mismatch")
	}
}

func TestPersistAckSkipsNonInboxDeliveries(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()

	c := testClient(t, srv.URL, true, nil)
	for _, item := range []delivery.Item{
		{EventID: "evt-plain", DedupKey: "evt-plain", WorkspaceID: "ws-1"},
		{EventID: "inbox:7", DedupKey: "", WorkspaceID: "ws-1"},
		{EventID: "inbox:7", DedupKey: "k", WorkspaceID: ""},
	} {
		if err := c.PersistAck(context.Background(), item); err != nil {
			t.Errorf("PersistAck(%+v): %v, want nil no-op", item, err)
		}
	}
	if calls.Load() != 0 {
		t.Errorf("mock calls = %d, want 0 (no inbox row to patch)", calls.Load())
	}
}

func TestAckInboxValidation(t *testing.T) {
	c := testClient(t, "http://127.0.0.1:1", false, nil)
	if err := c.AckInbox(context.Background(), "", "k", time.Now()); err == nil {
		t.Error("AckInbox with empty workspace = nil, want error")
	}
	if err := c.AckInbox(context.Background(), "ws-1", "", time.Now()); err == nil {
		t.Error("AckInbox with empty dedup_key = nil, want error")
	}
}

func TestPersistAckEscapesQueryValues(t *testing.T) {
	var got captured
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got.query = r.URL.RawQuery
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()

	c := testClient(t, srv.URL, false, nil)
	item := delivery.Item{EventID: "inbox:9", DedupKey: "a&b=c", WorkspaceID: "ws 1"}
	if err := c.PersistAck(context.Background(), item); err != nil {
		t.Fatal(err)
	}
	q, err := url.ParseQuery(got.query)
	if err != nil || q.Get("dedup_key") != "eq.a&b=c" || q.Get("workspace_id") != "eq.ws 1" {
		t.Errorf("query = %q decoded=%v err=%v, want escaped scoped filters", got.query, q, err)
	}
	if strings.Contains(got.query, "a&b=c") {
		t.Errorf("query contains unescaped dedup key: %q", got.query)
	}
}

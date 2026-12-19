package realtime

import (
	"encoding/json"
	"errors"
	"testing"
	"time"
)

const liveInsertPayload = `{"data":{"table":"tasks","type":"INSERT","record":{"id": 2, "title": "x", "created_at": "2026-12-19T18:04:32.072981+00:00", "workspace_id": "ws-1"},"columns":[{"name": "id", "type": "int8"}, {"name": "workspace_id", "type": "text"}],"errors":null,"schema":"public","commit_timestamp":"2026-12-19T18:04:32.633Z"},"ids":[125615128]}`

func TestParseLiveInsertShape(t *testing.T) {
	ev, err := ParseChangeEvent(json.RawMessage(liveInsertPayload))
	if err != nil {
		t.Fatal(err)
	}
	if ev.Type != "INSERT" || ev.Schema != "public" || ev.Table != "tasks" {
		t.Fatalf("event = %+v", ev)
	}
	if ev.WorkspaceID != "ws-1" || ev.RecordID != "2" || !ev.HasWorkspaceID {
		t.Fatalf("workspace/id = %q/%q has=%v", ev.WorkspaceID, ev.RecordID, ev.HasWorkspaceID)
	}
	if len(ev.Columns) != 2 || ev.Columns[0].Name != "id" || ev.Columns[1].Type != "text" {
		t.Fatalf("columns = %+v", ev.Columns)
	}
	wantTS := time.Date(2026, 12, 19, 18, 4, 32, 633000000, time.UTC)
	if !ev.CommitTimestamp.Equal(wantTS) {
		t.Fatalf("commit_timestamp = %v, want %v", ev.CommitTimestamp, wantTS)
	}
	if len(ev.SubscriptionIDs) != 1 || ev.SubscriptionIDs[0] != 125615128 {
		t.Fatalf("ids = %v", ev.SubscriptionIDs)
	}
	if ev.Record["title"] != "x" {
		t.Fatalf("record = %v", ev.Record)
	}
}

func TestParseUpdateAndDeleteShapes(t *testing.T) {
	update := `{"data":{"type":"UPDATE","schema":"public","table":"tasks","record":{"id":"t-9","workspace_id":"ws-1","state":"done"},"columns":[],"errors":null,"commit_timestamp":"2026-12-19T18:05:00Z"},"ids":[42]}`
	ev, err := ParseChangeEvent(json.RawMessage(update))
	if err != nil {
		t.Fatal(err)
	}
	if ev.Type != "UPDATE" || ev.RecordID != "t-9" || ev.Record["state"] != "done" {
		t.Fatalf("update = %+v", ev)
	}

	// DELETE may carry only the old key without workspace_id.
	del := `{"data":{"type":"DELETE","schema":"public","table":"tasks","record":{"id":7},"columns":[],"errors":null,"commit_timestamp":"2026-12-19T18:05:01Z"},"ids":[42]}`
	ev, err = ParseChangeEvent(json.RawMessage(del))
	if err != nil {
		t.Fatal(err)
	}
	if ev.Type != "DELETE" || ev.RecordID != "7" || ev.HasWorkspaceID {
		t.Fatalf("delete = %+v", ev)
	}

	// DELETE with an explicit old record.
	delOld := `{"data":{"type":"DELETE","schema":"public","table":"tasks","old":{"id":8,"workspace_id":"ws-1"},"errors":null},"ids":[42]}`
	ev, err = ParseChangeEvent(json.RawMessage(delOld))
	if err != nil {
		t.Fatal(err)
	}
	if ev.RecordID != "8" || ev.WorkspaceID != "ws-1" || ev.OldRecord["id"] == nil {
		t.Fatalf("delete-old = %+v", ev)
	}
}

func TestParseChangeErrorsPayload(t *testing.T) {
	payload := `{"data":{"type":"INSERT","schema":"public","table":"tasks","record":{"id":1,"workspace_id":"ws-1"},"errors":[{"code":"42501","message":"denied"}],"commit_timestamp":"2026-12-19T18:05:00Z"},"ids":[42]}`
	_, err := ParseChangeEvent(json.RawMessage(payload))
	if err == nil {
		t.Fatal("non-null errors must surface")
	}
	if !errors.Is(err, ErrChangeErrors) {
		t.Fatalf("err = %v, want ErrChangeErrors", err)
	}
	var ce *ChangeErrorsError
	if !errors.As(err, &ce) || ce.Errors == "" {
		t.Fatalf("typed err = %#v", err)
	}

	// Empty errors (null / []) are not errors.
	for _, raw := range []string{
		`{"data":{"type":"INSERT","schema":"public","table":"tasks","record":{"id":1,"workspace_id":"ws-1"},"errors":null}}`,
		`{"data":{"type":"INSERT","schema":"public","table":"tasks","record":{"id":1,"workspace_id":"ws-1"},"errors":[]}}`,
	} {
		if _, err := ParseChangeEvent(json.RawMessage(raw)); err != nil {
			t.Fatalf("empty errors must parse: %v (%s)", err, raw)
		}
	}
}

func TestParseUnknownAndMissingType(t *testing.T) {
	for _, raw := range []string{
		`{"data":{"type":"TRUNCATE","schema":"public","table":"tasks","errors":null}}`,
		`{"data":{"schema":"public","table":"tasks","errors":null}}`,
	} {
		if _, err := ParseChangeEvent(json.RawMessage(raw)); !errors.Is(err, ErrUnknownChange) {
			t.Fatalf("err = %v for %s, want ErrUnknownChange", err, raw)
		}
	}
	if _, err := ParseChangeEvent(json.RawMessage(`{"data":`)); err == nil {
		t.Fatal("malformed json must error")
	}
}

func TestParseSystemMessage(t *testing.T) {
	okPayload := `{"message":"Subscribed to PostgreSQL","status":"ok","extension":"postgres_changes","channel":"ws-1"}`
	msg, err := ParseSystemMessage(json.RawMessage(okPayload))
	if err != nil {
		t.Fatal(err)
	}
	if msg.Status != "ok" || msg.Channel != "ws-1" || msg.Extension != "postgres_changes" {
		t.Fatalf("system = %+v", msg)
	}

	badPayload := `{"message":"replication slot unavailable","status":"error","extension":"postgres_changes","channel":"ws-1"}`
	_, err = ParseSystemMessage(json.RawMessage(badPayload))
	if !errors.Is(err, ErrSystem) {
		t.Fatalf("err = %v, want ErrSystem", err)
	}
	var se *SystemError
	if !errors.As(err, &se) || se.Message != "replication slot unavailable" {
		t.Fatalf("typed system err = %#v", err)
	}
}

func TestParseReplySubscriptionsAndRejection(t *testing.T) {
	okPayload := `{"status":"ok","response":{"postgres_changes":[{"id":125615128,"event":"*","filter":"workspace_id=eq.ws-1","schema":"public","table":"tasks"},{"id":125615129,"event":"*","filter":"workspace_id=eq.ws-1","schema":"public","table":"questions"}]}}`
	reply, err := ParseReply(json.RawMessage(okPayload))
	if err != nil {
		t.Fatal(err)
	}
	if len(reply.Subscriptions) != 2 || reply.Subscriptions[1].Table != "questions" {
		t.Fatalf("reply = %+v", reply)
	}

	_, err = ParseReply(json.RawMessage(`{"status":"error","response":{"error":"denied"}}`))
	if !errors.Is(err, ErrJoinRejected) {
		t.Fatalf("err = %v, want ErrJoinRejected", err)
	}
}

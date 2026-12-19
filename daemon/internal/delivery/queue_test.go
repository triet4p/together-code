package delivery

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"togethercode/daemon/internal/clock"
	"togethercode/daemon/internal/realtime"
)

func testQueue(t *testing.T) (*Queue, *clock.Fake) {
	t.Helper()
	f := clock.NewFake(time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC))
	q, err := New(Config{AckTimeout: 30 * time.Second, DedupTTL: time.Hour, Clock: f})
	if err != nil {
		t.Fatal(err)
	}
	return q, f
}

func mustEnqueue(t *testing.T, q *Queue, in EnqueueInput) Item {
	t.Helper()
	item, inserted, err := q.Enqueue(in)
	if err != nil {
		t.Fatal(err)
	}
	if !inserted {
		t.Fatalf("enqueue of %s not inserted", in.EventID)
	}
	return item
}

// changePayload builds one postgres_changes payload in the observed
// data-wrapped shape, as the realtime mock server emits it.
func changePayload(table, typ string, record map[string]any) json.RawMessage {
	data := map[string]any{
		"type": typ, "schema": "public", "table": table, "record": record,
		"columns":          []map[string]string{{"name": "id", "type": "int8"}},
		"errors":           nil,
		"commit_timestamp": "2026-12-20T10:00:00Z",
	}
	raw, _ := json.Marshal(map[string]any{"data": data, "ids": []int64{1000}})
	return raw
}

func parseChange(t *testing.T, table, typ string, record map[string]any) realtime.ChangeEvent {
	t.Helper()
	ev, err := realtime.ParseChangeEvent(changePayload(table, typ, record))
	if err != nil {
		t.Fatal(err)
	}
	return ev
}

func TestRealtimeAndFallbackShapesCollapseToOneDelivery(t *testing.T) {
	q, f := testQueue(t)
	row := map[string]any{
		"id": json.Number("42"), "workspace_id": "ws-1",
		"dedup_key": "phone-msg-7", "message": "hello", "status": "pending",
	}
	ev := parseChange(t, "inbox", "INSERT", row)
	item, inserted, err := q.EnqueueChange(ev)
	if err != nil || !inserted {
		t.Fatalf("realtime enqueue inserted=%v err=%v", inserted, err)
	}
	if item.EventID != "inbox:42" || item.DedupKey != "phone-msg-7" {
		t.Fatalf("identity from realtime shape = %q/%q, want inbox:42/phone-msg-7", item.EventID, item.DedupKey)
	}

	// The same row arriving via the sparse fallback poll derives the
	// identical input and must collapse into the existing item.
	fb := InboxInput(row)
	got, inserted, err := q.Enqueue(fb)
	if err != nil {
		t.Fatal(err)
	}
	if inserted {
		t.Fatal("fallback enqueue inserted a second item for the same row")
	}
	if got.EventID != item.EventID || got.Seq != item.Seq {
		t.Fatalf("fallback collapsed to %q seq=%d, want %q seq=%d", got.EventID, got.Seq, item.EventID, item.Seq)
	}
	if m := q.Metrics(); m.Enqueued != 1 || m.Duplicates != 1 || m.Total != 1 {
		t.Fatalf("metrics = %+v, want enqueued/duplicates/total 1/1/1", m)
	}

	first, ok := q.Next()
	if !ok || first.EventID != item.EventID {
		t.Fatalf("first delivery = %+v ok=%v", first, ok)
	}
	if _, err := q.Ack(first.EventID); err != nil {
		t.Fatal(err)
	}
	f.Advance(2 * time.Hour) // past ack timeout and dedup TTL alike
	if _, ok := q.Next(); ok {
		t.Fatal("acked item redelivered after timeout")
	}
}

func TestTimeoutRetriesSameEventIDAndAckAfterRetryStops(t *testing.T) {
	q, f := testQueue(t)
	ev := parseChange(t, "events", "INSERT", map[string]any{
		"id": json.Number("9"), "workspace_id": "ws-1",
		"event_id": "evt-stable-1", "kind": "task.updated",
		"payload": map[string]any{"state": "done"},
	})
	item, inserted, err := q.EnqueueChange(ev)
	if err != nil || !inserted {
		t.Fatalf("enqueue inserted=%v err=%v", inserted, err)
	}
	if item.EventID != "evt-stable-1" || item.Kind != "task.updated" {
		t.Fatalf("events identity = %q kind=%q", item.EventID, item.Kind)
	}

	first, ok := q.Next()
	if !ok || first.Attempts != 1 || first.State != StateDelivered {
		t.Fatalf("first delivery = %+v ok=%v", first, ok)
	}
	// Still inside the ack window: no retry yet.
	f.Advance(29 * time.Second)
	if n := q.ExpireDelivered(); n != 0 {
		t.Fatalf("ExpireDelivered inside window = %d, want 0", n)
	}
	f.Advance(2 * time.Second)
	if n := q.ExpireDelivered(); n != 1 {
		t.Fatalf("ExpireDelivered after timeout = %d, want 1", n)
	}
	got, _ := q.Get("evt-stable-1")
	if got.State != StateQueued {
		t.Fatalf("state after expiry = %q, want queued", got.State)
	}

	second, ok := q.Next()
	if !ok {
		t.Fatal("no redelivery after timeout")
	}
	if second.EventID != "evt-stable-1" || second.Attempts != 2 || second.Seq != first.Seq {
		t.Fatalf("retry identity changed: %+v vs first %+v", second, first)
	}
	// Ack arriving after the retry acks the item exactly once.
	acked, err := q.Ack(second.EventID)
	if err != nil {
		t.Fatal(err)
	}
	if acked.State != StateAcked || acked.Attempts != 2 {
		t.Fatalf("acked = %+v", acked)
	}
	again, err := q.Ack(second.EventID) // idempotent
	if err != nil || again.State != StateAcked {
		t.Fatalf("repeat ack = %+v err=%v", again, err)
	}
	f.Advance(2 * time.Hour)
	if _, ok := q.Next(); ok {
		t.Fatal("acked-after-retry item redelivered")
	}
	m := q.Metrics()
	if m.Retries != 1 || m.Acks != 1 || m.Deliveries != 2 {
		t.Fatalf("metrics retries/acks/deliveries = %d/%d/%d, want 1/1/2", m.Retries, m.Acks, m.Deliveries)
	}
}

func TestAckStopsRetryWithoutRedelivery(t *testing.T) {
	q, f := testQueue(t)
	mustEnqueue(t, q, EnqueueInput{EventID: "e1", Kind: "inbox"})
	first, _ := q.Next()
	if _, err := q.Ack(first.EventID); err != nil {
		t.Fatal(err)
	}
	f.Advance(24 * time.Hour)
	if _, ok := q.Next(); ok {
		t.Fatal("acked item redelivered")
	}
	if n := q.ExpireDelivered(); n != 0 {
		t.Fatalf("ExpireDelivered on acked = %d, want 0", n)
	}
}

func TestSeqMonotonicInDeliveryOrder(t *testing.T) {
	q, _ := testQueue(t)
	a := mustEnqueue(t, q, EnqueueInput{EventID: "a"})
	b := mustEnqueue(t, q, EnqueueInput{EventID: "b"})
	// Duplicate offer for "a" must not consume a sequence number.
	if _, inserted, err := q.Enqueue(EnqueueInput{EventID: "a"}); err != nil || inserted {
		t.Fatalf("duplicate inserted=%v err=%v", inserted, err)
	}
	c := mustEnqueue(t, q, EnqueueInput{EventID: "c"})
	if a.Seq != 1 || b.Seq != 2 || c.Seq != 3 {
		t.Fatalf("seqs = %d/%d/%d, want 1/2/3", a.Seq, b.Seq, c.Seq)
	}
	for _, want := range []string{"a", "b", "c"} {
		got, ok := q.Next()
		if !ok || got.EventID != want {
			t.Fatalf("delivery order got %q ok=%v, want %q", got.EventID, ok, want)
		}
	}
	// All three delivered inside the ack window: a second Next cycle
	// hands out nothing until a timeout makes one due.
	if _, ok := q.Next(); ok {
		t.Fatal("delivered items inside ack window handed out again")
	}
}

func TestAckUnknownAndInvalidEnqueue(t *testing.T) {
	q, _ := testQueue(t)
	if _, err := q.Ack("nope"); err == nil {
		t.Fatal("Ack of unknown event_id succeeded")
	}
	if _, _, err := q.Enqueue(EnqueueInput{EventID: "  "}); err == nil {
		t.Fatal("Enqueue with blank event_id succeeded")
	}
}

func TestDedupKeyCollisionAcrossEventIDsCollapses(t *testing.T) {
	q, _ := testQueue(t)
	first := mustEnqueue(t, q, EnqueueInput{EventID: "evt-1", DedupKey: "dk-shared"})
	got, inserted, err := q.Enqueue(EnqueueInput{EventID: "evt-2", DedupKey: "dk-shared"})
	if err != nil || inserted {
		t.Fatalf("dedup collision inserted=%v err=%v", inserted, err)
	}
	if got.EventID != first.EventID {
		t.Fatalf("collision returned %q, want existing %q", got.EventID, first.EventID)
	}
}

func TestAckedRetentionExpiryAllowsLaterReenqueue(t *testing.T) {
	f := clock.NewFake(time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC))
	q, err := New(Config{AckTimeout: time.Second, DedupTTL: time.Minute, Clock: f})
	if err != nil {
		t.Fatal(err)
	}
	first := mustEnqueue(t, q, EnqueueInput{EventID: "e1"})
	delivered, _ := q.Next()
	if _, err := q.Ack(delivered.EventID); err != nil {
		t.Fatal(err)
	}
	f.Advance(2 * time.Minute) // beyond dedup retention
	second, inserted, err := q.Enqueue(EnqueueInput{EventID: "e1"})
	if err != nil || !inserted {
		t.Fatalf("post-retention enqueue inserted=%v err=%v", inserted, err)
	}
	if second.Seq != first.Seq+1 {
		t.Fatalf("seq after retention expiry = %d, want %d", second.Seq, first.Seq+1)
	}
}

func TestMessageFromChangeGenericTableIdentityStable(t *testing.T) {
	ev := parseChange(t, "tasks", "UPDATE", map[string]any{
		"id": json.Number("5"), "workspace_id": "ws-1", "state": "ready",
	})
	in, err := MessageFromChange(ev)
	if err != nil {
		t.Fatal(err)
	}
	if in.EventID == "" || in.Source != SourceRealtime || in.Kind != "tasks:update" {
		t.Fatalf("generic input = %+v", in)
	}
	again, err := MessageFromChange(ev)
	if err != nil {
		t.Fatal(err)
	}
	if again.EventID != in.EventID {
		t.Fatalf("redelivery identity differs: %q vs %q", again.EventID, in.EventID)
	}
}

func TestHealthComponentsHasNoMessageContent(t *testing.T) {
	q, _ := testQueue(t)
	mustEnqueue(t, q, EnqueueInput{EventID: "e1", Payload: json.RawMessage(`{"secret_text":"do-not-leak"}`)})
	for k, v := range q.HealthComponents() {
		if k == "" || v == "" {
			t.Fatalf("health component %q=%q empty", k, v)
		}
		if strings.Contains(v, "do-not-leak") {
			t.Fatalf("health component %q leaks payload: %q", k, v)
		}
	}
}

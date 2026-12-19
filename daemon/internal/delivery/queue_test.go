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

func TestGenericIdentityUnifiesRealtimeAndFallbackRowVersions(t *testing.T) {
	record := map[string]any{
		"id": json.Number("5"), "workspace_id": "ws-1", "state": "ready",
		"created_at": "2026-12-20T09:00:00Z", "updated_at": "2026-12-20T10:00:00Z",
	}
	realtimeIn, err := MessageFromChange(parseChange(t, "tasks", "UPDATE", record))
	if err != nil {
		t.Fatal(err)
	}
	// The fallback poll sees the same stored row (numbers decoded by a
	// JSON reader) and synthesizes the same change shape.
	raw, err := json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	fallbackRecord := map[string]any{}
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.UseNumber()
	if err := dec.Decode(&fallbackRecord); err != nil {
		t.Fatal(err)
	}
	fallbackIn, err := MessageFromChange(realtime.ChangeEvent{
		Type: "UPDATE", Table: "tasks", Record: fallbackRecord,
		RecordID: "5", WorkspaceID: "ws-1", HasWorkspaceID: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if fallbackIn.EventID != realtimeIn.EventID {
		t.Fatalf("identities differ: realtime %q fallback %q", realtimeIn.EventID, fallbackIn.EventID)
	}
	q, _ := testQueue(t)
	if _, inserted, err := q.Enqueue(realtimeIn); err != nil || !inserted {
		t.Fatalf("realtime enqueue inserted=%v err=%v", inserted, err)
	}
	fallbackIn.Source = SourceFallback
	if _, inserted, err := q.Enqueue(fallbackIn); err != nil || inserted {
		t.Fatalf("fallback enqueue inserted=%v err=%v, want deduped", inserted, err)
	}
	if m := q.Metrics(); m.Enqueued != 1 || m.Duplicates != 1 {
		t.Fatalf("metrics = %+v, want one enqueue and one duplicate", m)
	}
}

func TestDeleteIdentityDistinctFromInsertAtSameUpdatedAt(t *testing.T) {
	q, _ := testQueue(t)
	row := map[string]any{
		"id": json.Number("5"), "workspace_id": "ws-1", "state": "ready",
		"created_at": "2026-12-20T09:00:00Z", "updated_at": "2026-12-20T10:00:00Z",
	}
	insert, inserted, err := q.EnqueueChange(parseChange(t, "tasks", "INSERT", row))
	if err != nil || !inserted {
		t.Fatalf("insert enqueue inserted=%v err=%v", inserted, err)
	}
	// Under full replica identity the DELETE record is the deleted
	// row itself, carrying the same updated_at as the insert.
	delEv := parseChange(t, "tasks", "DELETE", row)
	del, inserted, err := q.EnqueueChange(delEv)
	if err != nil || !inserted {
		t.Fatalf("delete enqueue inserted=%v err=%v, want delivered not deduped", inserted, err)
	}
	if del.EventID == insert.EventID {
		t.Fatalf("delete identity %q collides with insert identity", del.EventID)
	}
	if del.Kind != "tasks:delete" {
		t.Fatalf("delete kind = %q, want tasks:delete", del.Kind)
	}
	// A redelivery of the same DELETE collapses into the one delete item.
	again, inserted, err := q.EnqueueChange(delEv)
	if err != nil || inserted {
		t.Fatalf("delete redelivery inserted=%v err=%v, want deduped", inserted, err)
	}
	if again.EventID != del.EventID || again.Seq != del.Seq {
		t.Fatalf("delete redelivery = %q seq=%d, want %q seq=%d", again.EventID, again.Seq, del.EventID, del.Seq)
	}
	m := q.Metrics()
	if m.Enqueued != 2 || m.Total != 2 || m.Duplicates != 1 || m.Dedup.Size != 2 {
		t.Fatalf("metrics = %+v, want 2 enqueued/total, 1 duplicate, dedup size 2", m)
	}
	// Both items deliver, in sequence order.
	first, ok := q.Next()
	if !ok || first.EventID != insert.EventID {
		t.Fatalf("first delivery = %+v ok=%v, want insert", first, ok)
	}
	second, ok := q.Next()
	if !ok || second.EventID != del.EventID {
		t.Fatalf("second delivery = %+v ok=%v, want delete", second, ok)
	}
}

func TestAckedInsertThenDeleteStillDelivered(t *testing.T) {
	q, _ := testQueue(t)
	row := map[string]any{
		"id": json.Number("5"), "workspace_id": "ws-1", "state": "ready",
		"created_at": "2026-12-20T09:00:00Z", "updated_at": "2026-12-20T10:00:00Z",
	}
	insert, _, err := q.EnqueueChange(parseChange(t, "tasks", "INSERT", row))
	if err != nil {
		t.Fatal(err)
	}
	delivered, ok := q.Next()
	if !ok || delivered.EventID != insert.EventID {
		t.Fatalf("delivery = %+v ok=%v, want insert", delivered, ok)
	}
	if _, err := q.Ack(delivered.EventID); err != nil {
		t.Fatal(err)
	}
	// The acked insert's seen-store entry must not swallow the delete.
	del, inserted, err := q.EnqueueChange(parseChange(t, "tasks", "DELETE", row))
	if err != nil || !inserted {
		t.Fatalf("delete after ack inserted=%v err=%v, want delivered", inserted, err)
	}
	next, ok := q.Next()
	if !ok || next.EventID != del.EventID || next.Kind != "tasks:delete" {
		t.Fatalf("delivery after ack = %+v ok=%v, want the delete item", next, ok)
	}
}

func TestInsertUpdateSameVersionStillCollapses(t *testing.T) {
	q, _ := testQueue(t)
	record := map[string]any{
		"id": json.Number("5"), "workspace_id": "ws-1", "state": "ready",
		"created_at": "2026-12-20T09:00:00Z", "updated_at": "2026-12-20T10:00:00Z",
	}
	insert, inserted, err := q.EnqueueChange(parseChange(t, "tasks", "INSERT", record))
	if err != nil || !inserted {
		t.Fatalf("insert enqueue inserted=%v err=%v", inserted, err)
	}
	// An UPDATE redelivery of the same row version (same updated_at)
	// still collapses into the inserted item.
	updated, inserted, err := q.EnqueueChange(parseChange(t, "tasks", "UPDATE", record))
	if err != nil || inserted {
		t.Fatalf("update redelivery inserted=%v err=%v, want deduped", inserted, err)
	}
	if updated.EventID != insert.EventID || updated.Seq != insert.Seq {
		t.Fatalf("update collapsed to %q seq=%d, want %q seq=%d", updated.EventID, updated.Seq, insert.EventID, insert.Seq)
	}
	if m := q.Metrics(); m.Enqueued != 1 || m.Duplicates != 1 || m.Total != 1 {
		t.Fatalf("metrics = %+v, want one item and one duplicate", m)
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

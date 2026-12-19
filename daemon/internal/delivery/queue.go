// Package delivery implements the daemon's external-message delivery
// lifecycle: enqueue by stable event identity with a dedup key and a
// monotonic sequence number, delivery in sequence order, ack by event
// identity, and timeout-retry that redelivers the same event identity.
//
// States follow the inbox row lifecycle exactly: queued -> delivered ->
// acked. Delivery is at-least-once: an item that is delivered but not
// acked within the configured ack timeout becomes due again and is
// redelivered with the same event_id (attempts increments, the identity
// never changes), so receivers dedup on event_id. An acked item never
// redelivers, and re-enqueueing an identity that was already seen —
// from a Realtime redelivery or from the fallback path alike —
// collapses into the single existing item instead of creating a second
// delivery.
//
// The queue is process-local memory. Acked items are retained only
// within the shared dedup store's retention bounds (capacity and TTL,
// exposed through Metrics); pending items are never pruned.
package delivery

import (
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"togethercode/daemon/internal/clock"
	"togethercode/daemon/internal/dedup"
)

// Delivery states, mirroring the inbox status values.
const (
	StateQueued    = "queued"
	StateDelivered = "delivered"
	StateAcked     = "acked"
)

// Enqueue sources recorded for provenance.
const (
	SourceRealtime = "realtime"
	SourceFallback = "fallback"
	SourceLocal    = "local"
)

// DefaultAckTimeout is the delivered-but-unacked window after which an
// item is retried, applied when Config leaves it zero.
const DefaultAckTimeout = 30 * time.Second

var (
	// ErrNotFound is returned when an operation names an unknown event_id.
	ErrNotFound = errors.New("delivery: event not found")
	errInvalid  = errors.New("invalid value")
)

// Item is one enqueued external message.
type Item struct {
	Seq           uint64
	EventID       string
	DedupKey      string
	Kind          string
	Payload       json.RawMessage
	WorkspaceID   string
	Source        string
	TargetAgentID string
	TargetSession string
	State         string
	Attempts      int
	EnqueuedAt    time.Time
	DeliveredAt   time.Time // last delivery; zero until first delivery
	Deadline      time.Time // ack deadline of the last delivery; zero until delivered
	AckedAt       time.Time // zero until acked
}

// EnqueueInput is one message offered to the queue.
type EnqueueInput struct {
	EventID       string
	DedupKey      string // empty derives from EventID
	Kind          string
	Payload       json.RawMessage
	WorkspaceID   string
	Source        string // empty defaults to SourceLocal
	TargetAgentID string
	TargetSession string
}

// Config configures a Queue. Zero fields take the documented defaults.
type Config struct {
	// AckTimeout is how long a delivered item may stay unacked before
	// it becomes due for retry. Default DefaultAckTimeout.
	AckTimeout time.Duration
	// DedupCapacity and DedupTTL bound the shared seen-store retention.
	// Defaults are the dedup package defaults.
	DedupCapacity int
	DedupTTL      time.Duration
	Clock         clock.Clock
}

// Metrics is a point-in-time snapshot for the health endpoint.
type Metrics struct {
	Queued     int
	Delivered  int
	Acked      int
	Total      int // items currently retained (all states)
	NextSeq    uint64
	Enqueued   int // items ever inserted
	Duplicates int // enqueue offers collapsed as duplicates
	Deliveries int // delivery attempts handed out by Next
	Retries    int // deliveries beyond the first attempt of an item
	Acks       int // distinct items acked
	AckTimeout time.Duration
	Dedup      dedup.Stats
}

// Queue is the thread-safe delivery queue.
type Queue struct {
	mu         sync.Mutex
	clk        clock.Clock
	ackTimeout time.Duration
	dedupStore *dedup.Store

	items      map[string]*Item  // by event_id
	byDedup    map[string]string // dedup key -> event_id
	nextSeq    uint64
	enqueued   int
	duplicate  int
	deliveries int
	retries    int
	acks       int
}

// New validates cfg and returns an empty Queue.
func New(cfg Config) (*Queue, error) {
	ackTimeout := cfg.AckTimeout
	if ackTimeout == 0 {
		ackTimeout = DefaultAckTimeout
	}
	if ackTimeout < 0 {
		return nil, fmt.Errorf("delivery: ack_timeout: %w", errInvalid)
	}
	clk := cfg.Clock
	if clk == nil {
		clk = clock.NewReal()
	}
	store, err := dedup.New(dedup.Config{
		Capacity: cfg.DedupCapacity,
		TTL:      cfg.DedupTTL,
		Clock:    clk,
	})
	if err != nil {
		return nil, fmt.Errorf("delivery: %w", err)
	}
	return &Queue{
		clk:        clk,
		ackTimeout: ackTimeout,
		dedupStore: store,
		items:      make(map[string]*Item),
		byDedup:    make(map[string]string),
		nextSeq:    1,
	}, nil
}

// DedupStore returns the shared seen-store this queue consults. The
// fallback path must consult the same store (or enqueue through this
// queue) so a row already delivered via Realtime is never enqueued a
// second time.
func (q *Queue) DedupStore() *dedup.Store { return q.dedupStore }

// Enqueue inserts in by stable identity. It reports whether a new item
// was inserted; when the event_id (or its dedup key) was already seen,
// the existing item is returned with inserted=false and no new delivery
// is created — even if the existing item is already acked.
func (q *Queue) Enqueue(in EnqueueInput) (Item, bool, error) {
	eventID := strings.TrimSpace(in.EventID)
	if eventID == "" {
		return Item{}, false, fmt.Errorf("delivery: event_id is required: %w", errInvalid)
	}
	dedupKey := strings.TrimSpace(in.DedupKey)
	if dedupKey == "" {
		dedupKey = eventID
	}
	source := strings.TrimSpace(in.Source)
	if source == "" {
		source = SourceLocal
	}

	q.mu.Lock()
	defer q.mu.Unlock()
	q.pruneAckedLocked(q.clk.Now())

	if existing, ok := q.items[eventID]; ok {
		q.duplicate++
		return copyItem(existing), false, nil
	}
	if ownerID, ok := q.byDedup[dedupKey]; ok {
		if existing, ok := q.items[ownerID]; ok {
			q.duplicate++
			return copyItem(existing), false, nil
		}
		delete(q.byDedup, dedupKey)
	}
	if q.dedupStore.CheckAndAdd(dedupKey) {
		// Seen before but the retained item is gone (its acked record
		// was pruned while the dedup entry survived, or the key was
		// recorded outside this queue). Collapse to one delivery by
		// reporting a duplicate without inserting.
		q.duplicate++
		return Item{EventID: eventID, DedupKey: dedupKey, State: StateAcked}, false, nil
	}

	now := q.clk.Now()
	item := &Item{
		Seq:           q.nextSeq,
		EventID:       eventID,
		DedupKey:      dedupKey,
		Kind:          strings.TrimSpace(in.Kind),
		WorkspaceID:   strings.TrimSpace(in.WorkspaceID),
		Source:        source,
		TargetAgentID: strings.TrimSpace(in.TargetAgentID),
		TargetSession: strings.TrimSpace(in.TargetSession),
		State:         StateQueued,
		EnqueuedAt:    now,
	}
	if len(in.Payload) > 0 {
		item.Payload = append(json.RawMessage(nil), in.Payload...)
	}
	q.nextSeq++
	q.enqueued++
	q.items[eventID] = item
	q.byDedup[dedupKey] = eventID
	return copyItem(item), true, nil
}

// Next hands out the oldest due item in sequence order and marks it
// delivered: delivered items whose ack deadline passed become due again
// (retry), queued items are due immediately. A delivered item still
// inside its ack window is skipped, so one unacked message does not
// block later ones. Each hand-out increments Attempts; an acked item is
// never handed out again.
func (q *Queue) Next() (Item, bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	now := q.clk.Now()
	q.expireDeliveredLocked(now)

	var best *Item
	for _, item := range q.items {
		if item.State != StateQueued {
			continue
		}
		if best == nil || item.Seq < best.Seq {
			best = item
		}
	}
	if best == nil {
		return Item{}, false
	}
	if best.Attempts > 0 {
		q.retries++
	}
	best.Attempts++
	best.State = StateDelivered
	best.DeliveredAt = now
	best.Deadline = now.Add(q.ackTimeout)
	q.deliveries++
	return copyItem(best), true
}

// ExpireDelivered moves every delivered item whose ack deadline has
// passed back to queued, preserving its event_id for redelivery. It
// returns how many items became due again. Next applies the same expiry
// implicitly; this form exists for callers (and tests) that want the
// transition observed on its own.
func (q *Queue) ExpireDelivered() int {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.expireDeliveredLocked(q.clk.Now())
}

func (q *Queue) expireDeliveredLocked(now time.Time) int {
	n := 0
	for _, item := range q.items {
		if item.State == StateDelivered && !item.Deadline.IsZero() && !item.Deadline.After(now) {
			item.State = StateQueued
			n++
		}
	}
	return n
}

// Ack marks the item named by event_id acked, by whichever attempt is
// current: an ack arriving after a retry still acks the item exactly
// once, and acked items never redeliver. Acking a queued (not yet
// delivered) item is accepted and prevents its delivery. Acking an
// already-acked item is idempotent and returns it unchanged.
func (q *Queue) Ack(eventID string) (Item, error) {
	eventID = strings.TrimSpace(eventID)
	q.mu.Lock()
	defer q.mu.Unlock()
	item, ok := q.items[eventID]
	if !ok {
		return Item{}, fmt.Errorf("delivery: ack %q: %w", eventID, ErrNotFound)
	}
	if item.State != StateAcked {
		item.State = StateAcked
		item.AckedAt = q.clk.Now()
		q.acks++
	}
	return copyItem(item), nil
}

// Get returns a copy of the retained item for event_id.
func (q *Queue) Get(eventID string) (Item, bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	item, ok := q.items[strings.TrimSpace(eventID)]
	if !ok {
		return Item{}, false
	}
	return copyItem(item), true
}

// Metrics returns the current counters, pruning acked items that have
// aged out of dedup retention first.
func (q *Queue) Metrics() Metrics {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.pruneAckedLocked(q.clk.Now())
	m := Metrics{
		NextSeq:    q.nextSeq,
		Enqueued:   q.enqueued,
		Duplicates: q.duplicate,
		Deliveries: q.deliveries,
		Retries:    q.retries,
		Acks:       q.acks,
		AckTimeout: q.ackTimeout,
	}
	for _, item := range q.items {
		m.Total++
		switch item.State {
		case StateQueued:
			m.Queued++
		case StateDelivered:
			m.Delivered++
		case StateAcked:
			m.Acked++
		}
	}
	m.Dedup = q.dedupStore.Stats()
	return m
}

// HealthComponents returns a single-component status map for the health
// endpoint. Values are operational counters only, never message content
// or credentials.
func (q *Queue) HealthComponents() map[string]string {
	m := q.Metrics()
	return map[string]string{
		"delivery_queue": fmt.Sprintf("queued=%d delivered=%d acked=%d duplicates=%d retries=%d dedup_size=%d/%d",
			m.Queued, m.Delivered, m.Acked, m.Duplicates, m.Retries, m.Dedup.Size, m.Dedup.Capacity),
	}
}

// pruneAckedLocked drops acked items whose acked records have aged past
// the dedup TTL, and forgets their dedup keys so retention stays in
// step. Queued and delivered items are never pruned.
func (q *Queue) pruneAckedLocked(now time.Time) {
	_, ttl := q.dedupStore.Retention()
	var drop []string
	for id, item := range q.items {
		if item.State == StateAcked && !item.AckedAt.IsZero() && !item.AckedAt.Add(ttl).After(now) {
			drop = append(drop, id)
		}
	}
	sort.Strings(drop)
	for _, id := range drop {
		item := q.items[id]
		delete(q.items, id)
		if q.byDedup[item.DedupKey] == id {
			delete(q.byDedup, item.DedupKey)
			q.dedupStore.Forget(item.DedupKey)
		}
	}
}

func copyItem(item *Item) Item {
	out := *item
	if item.Payload != nil {
		out.Payload = append(json.RawMessage(nil), item.Payload...)
	}
	return out
}

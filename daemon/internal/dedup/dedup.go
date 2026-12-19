// Package dedup is the bounded seen-store shared by every delivery
// path (Realtime dispatch and the sparse fallback alike).
//
// One store instance is consulted before an externally originated
// message is enqueued: CheckAndAdd atomically records a dedup key and
// reports whether it was already seen. Retention is bounded two ways,
// so memory cannot grow without limit: entries expire after a TTL, and
// the store never holds more than a fixed capacity (oldest entries are
// evicted first). The configured capacity and TTL are recorded and
// exposed through Retention and Stats. Evicted or expired keys may be
// accepted again if redelivered later; that is the documented cost of
// bounded retention, and it is why the TTL should comfortably exceed
// any redelivery window.
package dedup

import (
	"container/list"
	"errors"
	"fmt"
	"sync"
	"time"

	"togethercode/daemon/internal/clock"
)

// Default retention bounds applied when a Config leaves them zero.
const (
	DefaultCapacity = 4096
	DefaultTTL      = 24 * time.Hour
)

var errInvalid = errors.New("invalid value")

// Config configures a Store. Zero fields take the defaults above.
type Config struct {
	Capacity int
	TTL      time.Duration
	Clock    clock.Clock
}

type entry struct {
	key    string
	seenAt time.Time
}

// Stats is a point-in-time snapshot of the store.
type Stats struct {
	Size       int
	Capacity   int
	TTL        time.Duration
	Duplicates int // CheckAndAdd calls that found the key already present
	Added      int // CheckAndAdd calls that recorded a new key
	Evictions  int // entries removed to respect Capacity
	Expired    int // entries removed because their TTL elapsed
}

// Store is a thread-safe bounded seen-store.
type Store struct {
	mu       sync.Mutex
	capacity int
	ttl      time.Duration
	clk      clock.Clock

	order   *list.List // front = oldest, values are entry
	entries map[string]*list.Element

	duplicates int
	added      int
	evictions  int
	expired    int
}

// New validates cfg and returns a Store.
func New(cfg Config) (*Store, error) {
	capacity := cfg.Capacity
	if capacity == 0 {
		capacity = DefaultCapacity
	}
	if capacity < 0 {
		return nil, fmt.Errorf("dedup: capacity: %w", errInvalid)
	}
	ttl := cfg.TTL
	if ttl == 0 {
		ttl = DefaultTTL
	}
	if ttl < 0 {
		return nil, fmt.Errorf("dedup: ttl: %w", errInvalid)
	}
	clk := cfg.Clock
	if clk == nil {
		clk = clock.NewReal()
	}
	return &Store{
		capacity: capacity,
		ttl:      ttl,
		clk:      clk,
		order:    list.New(),
		entries:  make(map[string]*list.Element),
	}, nil
}

// Retention returns the configured bounds: maximum retained keys and
// per-key time-to-live.
func (s *Store) Retention() (capacity int, ttl time.Duration) {
	return s.capacity, s.ttl
}

// CheckAndAdd records key if it is not currently retained and reports
// whether the key was already seen. Expired entries are pruned first,
// so a key whose TTL elapsed counts as new. Empty keys are never
// recorded and never report a duplicate.
func (s *Store) CheckAndAdd(key string) bool {
	if key == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.clk.Now()
	s.pruneExpiredLocked(now)
	if _, ok := s.entries[key]; ok {
		s.duplicates++
		return true
	}
	el := s.order.PushBack(entry{key: key, seenAt: now})
	s.entries[key] = el
	s.added++
	for len(s.entries) > s.capacity {
		front := s.order.Front()
		if front == nil {
			break
		}
		oldest := front.Value.(entry)
		s.removeLocked(front)
		delete(s.entries, oldest.key)
		s.evictions++
	}
	return false
}

// Contains reports whether key is currently retained (unexpired).
func (s *Store) Contains(key string) bool {
	if key == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneExpiredLocked(s.clk.Now())
	_, ok := s.entries[key]
	return ok
}

// Forget removes key if retained. It reports whether an entry was
// removed.
func (s *Store) Forget(key string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	el, ok := s.entries[key]
	if !ok {
		return false
	}
	s.removeLocked(el)
	delete(s.entries, key)
	return true
}

// Stats returns a snapshot snapshot, pruning expired entries first so
// Size reflects only retained keys.
func (s *Store) Stats() Stats {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneExpiredLocked(s.clk.Now())
	return Stats{
		Size:       len(s.entries),
		Capacity:   s.capacity,
		TTL:        s.ttl,
		Duplicates: s.duplicates,
		Added:      s.added,
		Evictions:  s.evictions,
		Expired:    s.expired,
	}
}

func (s *Store) removeLocked(el *list.Element) {
	e := el.Value.(entry)
	s.order.Remove(el)
	delete(s.entries, e.key)
}

// pruneExpiredLocked removes every entry whose TTL has elapsed. The
// scan is bounded by the configured capacity.
func (s *Store) pruneExpiredLocked(now time.Time) {
	for el := s.order.Front(); el != nil; {
		next := el.Next()
		e := el.Value.(entry)
		if !e.seenAt.Add(s.ttl).After(now) {
			s.removeLocked(el)
			s.expired++
		}
		el = next
	}
}

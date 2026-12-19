package dedup

import (
	"testing"
	"time"

	"togethercode/daemon/internal/clock"
)

func newStore(t *testing.T, cfg Config) (*Store, *clock.Fake) {
	t.Helper()
	f := clock.NewFake(time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC))
	cfg.Clock = f
	s, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	return s, f
}

func TestCheckAndAddDuplicateAndEmptyKey(t *testing.T) {
	s, _ := newStore(t, Config{Capacity: 4, TTL: time.Hour})
	if s.CheckAndAdd("k1") {
		t.Fatal("first CheckAndAdd reported duplicate")
	}
	if !s.CheckAndAdd("k1") {
		t.Fatal("second CheckAndAdd did not report duplicate")
	}
	if s.CheckAndAdd("") {
		t.Fatal("empty key reported duplicate")
	}
	st := s.Stats()
	if st.Size != 1 || st.Duplicates != 1 || st.Added != 1 {
		t.Fatalf("stats = %+v, want size/duplicates/added 1/1/1", st)
	}
	if cap, ttl := s.Retention(); cap != 4 || ttl != time.Hour {
		t.Fatalf("Retention = %d/%v, want 4/1h", cap, ttl)
	}
}

func TestCapacityEvictsOldestAndBoundsSize(t *testing.T) {
	s, _ := newStore(t, Config{Capacity: 3, TTL: time.Hour})
	for _, k := range []string{"a", "b", "c", "d", "e"} {
		s.CheckAndAdd(k)
	}
	st := s.Stats()
	if st.Size != 3 {
		t.Fatalf("Size = %d, want capacity-bound 3", st.Size)
	}
	if st.Evictions != 2 {
		t.Fatalf("Evictions = %d, want 2", st.Evictions)
	}
	if s.Contains("a") || s.Contains("b") {
		t.Fatal("oldest keys should have been evicted")
	}
	if !s.Contains("c") || !s.Contains("d") || !s.Contains("e") {
		t.Fatal("newest keys should be retained")
	}
	// An evicted key is accepted again: bounded retention, not memory growth.
	if s.CheckAndAdd("a") {
		t.Fatal("evicted key should count as new")
	}
}

func TestTTLExpiry(t *testing.T) {
	s, f := newStore(t, Config{Capacity: 8, TTL: time.Minute})
	s.CheckAndAdd("k")
	f.Advance(59 * time.Second)
	if !s.CheckAndAdd("k") {
		t.Fatal("key inside TTL should be duplicate")
	}
	f.Advance(2 * time.Second)
	if s.Contains("k") {
		t.Fatal("key past TTL should be expired")
	}
	if s.CheckAndAdd("k") {
		t.Fatal("expired key should count as new")
	}
	if got := s.Stats().Expired; got < 1 {
		t.Fatalf("Expired = %d, want >= 1", got)
	}
}

func TestForget(t *testing.T) {
	s, _ := newStore(t, Config{Capacity: 4, TTL: time.Hour})
	s.CheckAndAdd("k")
	if !s.Forget("k") {
		t.Fatal("Forget of retained key returned false")
	}
	if s.Forget("k") {
		t.Fatal("second Forget returned true")
	}
	if s.CheckAndAdd("k") {
		t.Fatal("forgotten key should count as new")
	}
}

func TestInvalidConfigRejected(t *testing.T) {
	if _, err := New(Config{Capacity: -1}); err == nil {
		t.Fatal("negative capacity accepted")
	}
	if _, err := New(Config{TTL: -time.Second}); err == nil {
		t.Fatal("negative TTL accepted")
	}
}

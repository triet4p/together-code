package clock

import (
	"testing"
	"time"
)

func TestFakeAfterFiresOnlyAfterAdvance(t *testing.T) {
	start := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	f := NewFake(start)
	if !f.Now().Equal(start) {
		t.Fatalf("Now = %v, want %v", f.Now(), start)
	}
	ch := f.After(time.Minute)
	select {
	case v := <-ch:
		t.Fatalf("After fired early with %v", v)
	default:
	}
	f.Advance(30 * time.Second)
	select {
	case v := <-ch:
		t.Fatalf("After fired before deadline with %v", v)
	default:
	}
	f.Advance(30 * time.Second)
	select {
	case v := <-ch:
		if !v.Equal(start.Add(time.Minute)) {
			t.Fatalf("fired at %v, want deadline %v", v, start.Add(time.Minute))
		}
	default:
		t.Fatal("After did not fire at deadline")
	}
}

func TestFakeAfterNonPositiveFiresImmediately(t *testing.T) {
	f := NewFake(time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC))
	select {
	case <-f.After(0):
	default:
		t.Fatal("After(0) did not fire immediately")
	}
	if got := f.Waiters(); got != 0 {
		t.Fatalf("Waiters = %d, want 0", got)
	}
}

func TestRealNowIsCurrent(t *testing.T) {
	before := time.Now()
	got := NewReal().Now()
	after := time.Now()
	if got.Before(before) || got.After(after) {
		t.Fatalf("Real.Now = %v outside [%v, %v]", got, before, after)
	}
}

package realtime

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestDeriveWSURL(t *testing.T) {
	tests := []struct {
		name    string
		supaURL string
		key     string
		want    string
		wantErr bool
	}{
		{"supabase https", "https://abc123.supabase.co", "anonkey",
			"wss://abc123.supabase.co/realtime/v1/websocket?apikey=anonkey&vsn=1.0.0", false},
		{"http loopback", "http://127.0.0.1:54321", "k",
			"ws://127.0.0.1:54321/realtime/v1/websocket?apikey=k&vsn=1.0.0", false},
		{"already wss", "wss://abc.supabase.co", "k",
			"wss://abc.supabase.co/realtime/v1/websocket?apikey=k&vsn=1.0.0", false},
		{"trailing path dropped", "https://abc.supabase.co/", "k",
			"wss://abc.supabase.co/realtime/v1/websocket?apikey=k&vsn=1.0.0", false},
		{"empty key", "https://abc.supabase.co", "", "", true},
		{"bad scheme", "ftp://abc.example", "k", "", true},
		{"no host", "https://", "k", "", true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := DeriveWSURL(tc.supaURL, tc.key)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("DeriveWSURL(%q) = %q, want error", tc.supaURL, got)
				}
				return
			}
			if err != nil {
				t.Fatalf("DeriveWSURL(%q): %v", tc.supaURL, err)
			}
			if got != tc.want {
				t.Fatalf("DeriveWSURL(%q) = %q, want %q", tc.supaURL, got, tc.want)
			}
		})
	}
}

func TestRedactedURLStripsQuery(t *testing.T) {
	got := RedactedURL("wss://abc.supabase.co/realtime/v1/websocket?apikey=SECRET&vsn=1.0.0")
	if strings.Contains(got, "SECRET") || strings.Contains(got, "apikey") {
		t.Fatalf("redacted url leaks secret: %q", got)
	}
	if got != "wss://abc.supabase.co/realtime/v1/websocket" {
		t.Fatalf("redacted = %q", got)
	}
}

func TestBuildFilter(t *testing.T) {
	got, err := BuildFilter("workspace_id", "ws-123")
	if err != nil || got != "workspace_id=eq.ws-123" {
		t.Fatalf("plain filter = %q err=%v", got, err)
	}
	got, err = BuildFilter("workspace_id", "a,b(c)")
	if err != nil || got != `workspace_id=eq."a,b(c)"` {
		t.Fatalf("quoted filter = %q err=%v", got, err)
	}
	if _, err := BuildFilter("", "x"); err == nil {
		t.Fatal("empty column: want error")
	}
	if _, err := BuildFilter("workspace_id", ""); err == nil {
		t.Fatal("empty value: want error")
	}
}

func TestSubscriptionsForDefaultTables(t *testing.T) {
	subs, err := SubscriptionsFor("ws-1", "public", DefaultTables)
	if err != nil {
		t.Fatal(err)
	}
	if len(subs) != len(DefaultTables) {
		t.Fatalf("subscriptions = %d, want %d", len(subs), len(DefaultTables))
	}
	for i, sub := range subs {
		if sub.Table != DefaultTables[i] || sub.Event != "*" || sub.Schema != "public" {
			t.Fatalf("sub[%d] = %+v", i, sub)
		}
		if sub.Filter != "workspace_id=eq.ws-1" {
			t.Fatalf("sub[%d] filter = %q", i, sub.Filter)
		}
	}
	if _, err := SubscriptionsFor("", "public", DefaultTables); err == nil {
		t.Fatal("empty workspace: want error")
	}
	if _, err := SubscriptionsFor("ws-1", "public", nil); err == nil {
		t.Fatal("no tables: want error")
	}
}

func TestBuildJoinMessageMultiTableAndToken(t *testing.T) {
	subs, err := SubscriptionsFor("ws-1", "public", []string{"tasks", "questions"})
	if err != nil {
		t.Fatal(err)
	}
	msg, err := BuildJoinMessage("ws-1", subs, "scoped-token", "7", "7")
	if err != nil {
		t.Fatal(err)
	}
	if msg.Topic != "realtime:ws-1" || msg.Event != "phx_join" || msg.Ref != "7" || msg.JoinRef != "7" {
		t.Fatalf("join header = %+v", msg)
	}
	var p struct {
		Config struct {
			PostgresChanges []PostgresChangeConfig `json:"postgres_changes"`
		} `json:"config"`
		AccessToken string `json:"access_token"`
	}
	if err := json.Unmarshal(msg.Payload, &p); err != nil {
		t.Fatal(err)
	}
	if len(p.Config.PostgresChanges) != 2 || p.AccessToken != "scoped-token" {
		t.Fatalf("join payload = %+v", p)
	}
	// Empty token omits the field entirely.
	msg2, err := BuildJoinMessage("ws-1", subs, "", "8", "8")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(msg2.Payload), "access_token") {
		t.Fatalf("empty token must be omitted: %s", msg2.Payload)
	}
	if _, err := BuildJoinMessage("ws-1", nil, "", "8", "8"); err == nil {
		t.Fatal("no changes: want error")
	}
	if _, err := BuildJoinMessage("", subs, "", "8", "8"); err == nil {
		t.Fatal("empty suffix: want error")
	}
}

func TestHeartbeatMessageShape(t *testing.T) {
	msg := HeartbeatMessage("42")
	if msg.Topic != "phoenix" || msg.Event != "heartbeat" || msg.Ref != "42" {
		t.Fatalf("heartbeat = %+v", msg)
	}
	if DefaultHeartbeatInterval != 15*time.Second || MaxHeartbeatInterval != 25*time.Second {
		t.Fatalf("heartbeat defaults = %s max %s", DefaultHeartbeatInterval, MaxHeartbeatInterval)
	}
}

func TestBackoffDelayExact(t *testing.T) {
	zero := func() float64 { return 0 }
	half := func() float64 { return 0.5 }
	base, max := time.Second, 30*time.Second
	cases := []struct {
		attempt int
		rand    func() float64
		want    time.Duration
	}{
		{0, zero, 500 * time.Millisecond},
		{1, zero, time.Second},
		{2, zero, 2 * time.Second},
		{5, zero, 15 * time.Second}, // capped exponential 30s, half = 15s
		{9, zero, 15 * time.Second}, // stays capped
		{0, half, 750 * time.Millisecond},
		{1, half, 1500 * time.Millisecond},
		{-3, zero, 500 * time.Millisecond}, // negative attempt clamped
	}
	for _, tc := range cases {
		if got := BackoffDelay(tc.attempt, base, max, tc.rand); got != tc.want {
			t.Fatalf("BackoffDelay(%d) = %s, want %s", tc.attempt, got, tc.want)
		}
	}
	// Jitter bounds: result in [exp/2, exp).
	got := BackoffDelay(3, base, max, func() float64 { return 0.999 })
	if got < 4*time.Second || got >= 8*time.Second {
		t.Fatalf("jittered backoff = %s, want in [4s,8s)", got)
	}
	// Defaults: non-positive base falls back to 1s.
	if got := BackoffDelay(0, 0, 0, zero); got != 500*time.Millisecond {
		t.Fatalf("default base backoff = %s", got)
	}
}

func TestBackoffTrackerResetsAfterJoin(t *testing.T) {
	zero := func() float64 { return 0 }
	tr := backoffTracker{}
	base, max := 100*time.Millisecond, 800*time.Millisecond
	// Consecutive failures (no successful join) grow exponentially to cap.
	wantFailures := []time.Duration{
		50 * time.Millisecond, 100 * time.Millisecond, 200 * time.Millisecond,
		400 * time.Millisecond, 400 * time.Millisecond,
	}
	for i, want := range wantFailures {
		if got := tr.next(false, base, max, zero); got != want {
			t.Fatalf("failure %d delay = %s, want %s", i, got, want)
		}
	}
	// A session whose join reply was ok resets the sequence to base.
	if got := tr.next(true, base, max, zero); got != 50*time.Millisecond {
		t.Fatalf("post-join delay = %s, want 50ms (reset)", got)
	}
	// Growth resumes from the reset point on further failures.
	if got := tr.next(false, base, max, zero); got != 100*time.Millisecond {
		t.Fatalf("second post-join failure delay = %s, want 100ms", got)
	}
	if got := tr.next(false, base, max, zero); got != 200*time.Millisecond {
		t.Fatalf("third post-join failure delay = %s, want 200ms", got)
	}
}

func TestNewValidation(t *testing.T) {
	valid := Config{
		SupabaseURL: "https://abc.supabase.co", APIKey: "k", WorkspaceID: "ws-1",
	}
	if _, err := New(valid); err != nil {
		t.Fatalf("valid config rejected: %v", err)
	}
	bad := []struct {
		name   string
		mutate func(*Config)
	}{
		{"missing workspace", func(c *Config) { c.WorkspaceID = "" }},
		{"heartbeat over protocol max", func(c *Config) { c.HeartbeatInterval = 26 * time.Second }},
		{"backoff max below min", func(c *Config) { c.ReconnectBackoffMin = 5 * time.Second; c.ReconnectBackoffMax = time.Second }},
		{"bad table identifier", func(c *Config) { c.Tables = []string{"tasks;drop"} }},
		{"bad schema identifier", func(c *Config) { c.Schema = "public.x" }},
		{"negative buffer", func(c *Config) { c.BufferSize = -1 }},
		{"missing api key", func(c *Config) { c.APIKey = "" }},
		{"bad wsurl scheme", func(c *Config) { c.WSURL = "http://127.0.0.1:1" }},
	}
	for _, tc := range bad {
		t.Run(tc.name, func(t *testing.T) {
			cfg := valid
			tc.mutate(&cfg)
			if _, err := New(cfg); err == nil {
				t.Fatal("want validation error")
			}
		})
	}
	// Boundary: exactly the protocol maximum heartbeat is accepted.
	cfg := valid
	cfg.HeartbeatInterval = MaxHeartbeatInterval
	if _, err := New(cfg); err != nil {
		t.Fatalf("25s heartbeat must be accepted: %v", err)
	}
	// Default tables are wired when none are given.
	client, err := New(valid)
	if err != nil {
		t.Fatal(err)
	}
	if len(client.Subscriptions()) != len(DefaultTables) {
		t.Fatalf("default subscriptions = %d", len(client.Subscriptions()))
	}
	if client.ComponentStatus() != StateDown {
		t.Fatalf("initial state = %q, want down", client.ComponentStatus())
	}
}

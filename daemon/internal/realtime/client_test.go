package realtime

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func waitFor(t *testing.T, timeout time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func testConfig(wsURL string, errs chan<- error) Config {
	return Config{
		WSURL:               wsURL,
		WorkspaceID:         "ws-mock-1",
		Tables:              []string{"tasks", "questions"},
		HeartbeatInterval:   100 * time.Millisecond,
		ReconnectBackoffMin: 10 * time.Millisecond,
		ReconnectBackoffMax: 20 * time.Millisecond,
		RandFloat:           func() float64 { return 0 },
		OnError: func(err error) {
			select {
			case errs <- err:
			default:
			}
		},
	}
}

// TestDropReconnectRejoinAndDispatch drives the full lifecycle against the
// mock: join (multi-table, scoped token in join payload only), heartbeat
// acks, other-workspace event filtered by the second layer, matching
// INSERT/UPDATE/DELETE dispatched, an errors payload and a system error
// surfaced as typed errors, then a forced drop -> reconnect -> rejoin,
// then cancel -> phx_leave.
func TestDropReconnectRejoinAndDispatch(t *testing.T) {
	mock := startMockPhoenix(t)
	var logBuf bytes.Buffer
	errCh := make(chan error, 64)

	const fakeToken = "scoped-test-token-NOT-REAL"
	mock.onFirstJoinScript = func(m *mockPhoenix, conn *wsConn, topic string) {
		time.Sleep(30 * time.Millisecond)
		other := m.changeMessage(topic, "tasks", "INSERT",
			map[string]any{"id": 1, "workspace_id": "ws-other"}, m.subID("tasks"))
		if err := m.send(conn, other); err != nil {
			return
		}
		matchIns := m.changeMessage(topic, "tasks", "INSERT",
			map[string]any{"id": 2, "workspace_id": "ws-mock-1", "state": "pending"}, m.subID("tasks"))
		if err := m.send(conn, matchIns); err != nil {
			return
		}
		matchUpd := m.changeMessage(topic, "tasks", "UPDATE",
			map[string]any{"id": 2, "workspace_id": "ws-mock-1", "state": "done"}, m.subID("tasks"))
		if err := m.send(conn, matchUpd); err != nil {
			return
		}
		matchDel := m.changeMessage(topic, "questions", "DELETE",
			map[string]any{"id": 9, "workspace_id": "ws-mock-1"}, m.subID("questions"))
		if err := m.send(conn, matchDel); err != nil {
			return
		}
		errPayload := m.changeMessageErrs(topic, "tasks", "INSERT",
			map[string]any{"id": 3, "workspace_id": "ws-mock-1"}, m.subID("tasks"),
			json.RawMessage(`[{"code":"42501","message":"denied"}]`))
		if err := m.send(conn, errPayload); err != nil {
			return
		}
		if err := m.send(conn, m.systemMessage(topic, "error", "slot unavailable")); err != nil {
			return
		}
		time.Sleep(50 * time.Millisecond)
		dropConn(conn)
	}

	cfg := testConfig(mock.URL(), errCh)
	cfg.AccessToken = fakeToken
	cfg.Logger = slog.New(slog.NewJSONHandler(&logBuf, nil))
	client, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)
	go func() { runDone <- client.Run(ctx) }()

	waitFor(t, 5*time.Second, "join + dispatch + reconnect", func() bool {
		st := client.Status()
		return st.Stats.Joins >= 2 && st.Stats.Dispatched == 3 && st.Stats.Reconnects >= 1
	})
	st := client.Status()
	if st.Stats.FilteredOut < 1 {
		t.Fatalf("filtered-out = %d, want >=1 (other workspace)", st.Stats.FilteredOut)
	}
	if st.Stats.ChangeErrors != 1 {
		t.Fatalf("change errors = %d, want 1", st.Stats.ChangeErrors)
	}
	if st.Stats.SystemErrors != 1 {
		t.Fatalf("system errors = %d, want 1", st.Stats.SystemErrors)
	}
	if st.State != StateHealthy && st.State != StateDegraded {
		t.Fatalf("state after rejoin = %q", st.State)
	}
	// Drain dispatched events and verify typed contents.
	var got []ChangeEvent
drain:
	for {
		select {
		case ev := <-client.Events():
			got = append(got, ev)
		default:
			break drain
		}
	}
	if len(got) != 3 {
		t.Fatalf("dispatched events = %d, want 3: %+v", len(got), got)
	}
	if got[0].Type != "INSERT" || got[1].Type != "UPDATE" || got[2].Type != "DELETE" {
		t.Fatalf("event types = %q %q %q", got[0].Type, got[1].Type, got[2].Type)
	}
	if got[2].Table != "questions" || got[2].RecordID != "9" {
		t.Fatalf("delete event = %+v", got[2])
	}
	// Subscription id -> table mapping from the join reply.
	table, ok := client.SubscriptionTable(mock.subID("tasks"))
	if !ok || table != "tasks" {
		t.Fatalf("subscription mapping = %q %v", table, ok)
	}
	// Typed errors reached OnError.
	var sawChange, sawSystem bool
collectErrors:
	for {
		select {
		case e := <-errCh:
			if errors.Is(e, ErrChangeErrors) {
				sawChange = true
			}
			var se *SystemError
			if errors.As(e, &se) {
				sawSystem = true
			}
		default:
			break collectErrors
		}
	}
	if !sawChange || !sawSystem {
		t.Fatalf("OnError saw change=%v system=%v", sawChange, sawSystem)
	}
	// Join payload carried the scoped token and the workspace filters;
	// the client log must never contain it.
	joins, _, _ := mock.snapshot()
	if len(joins) < 2 {
		t.Fatalf("mock joins = %d", len(joins))
	}
	if joins[0].AccessTokenIn != fakeToken {
		t.Fatal("scoped token missing from join payload")
	}
	for _, ch := range joins[0].Changes {
		if ch.Filter != "workspace_id=eq.ws-mock-1" {
			t.Fatalf("join filter = %q", ch.Filter)
		}
	}
	if strings.Contains(logBuf.String(), fakeToken) {
		t.Fatal("scoped token leaked into client logs")
	}
	if strings.Contains(logBuf.String(), "ws://") && strings.Contains(logBuf.String(), "apikey=") {
		t.Fatal("raw dial url with apikey leaked into logs")
	}

	cancel()
	select {
	case err := <-runDone:
		if err != nil {
			t.Fatalf("Run returned %v on cancel", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return after cancel")
	}
	// Run returning proves the client wrote phx_leave and closed; the
	// mock observes it asynchronously, so poll briefly for the record
	// instead of racing its reader goroutine.
	waitFor(t, 2*time.Second, "mock observed phx_leave", func() bool {
		_, leaves, _ := mock.snapshot()
		return len(leaves) >= 1
	})
	_, leaves, _ := mock.snapshot()
	foundLeave := false
	for _, topic := range leaves {
		if strings.HasPrefix(topic, "realtime:") {
			foundLeave = true
		}
	}
	if !foundLeave {
		t.Fatalf("mock leaves = %v, want a phx_leave", leaves)
	}
	if client.ComponentStatus() != StateDown {
		t.Fatalf("state after cancel = %q, want down", client.ComponentStatus())
	}
}

func TestCancelSendsLeaveAndHeartbeatAcks(t *testing.T) {
	mock := startMockPhoenix(t)
	errCh := make(chan error, 16)
	client, err := New(testConfig(mock.URL(), errCh))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)
	go func() { runDone <- client.Run(ctx) }()

	waitFor(t, 5*time.Second, "healthy with heartbeat ack", func() bool {
		st := client.Status()
		return st.Stats.Joins >= 1 && st.Stats.HeartbeatAcks >= 1 && st.State == StateHealthy
	})
	if client.Status().LastHeartbeatAckAt.IsZero() {
		t.Fatal("last heartbeat ack timestamp not recorded")
	}
	cancel()
	select {
	case <-runDone:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return after cancel")
	}
	// As above, the mock records the leave asynchronously after the
	// client closes; poll for exactly the one expected record.
	waitFor(t, 2*time.Second, "mock observed exactly one phx_leave", func() bool {
		_, leaves, _ := mock.snapshot()
		return len(leaves) == 1
	})
	_, leaves, heartbeats := mock.snapshot()
	if len(leaves) != 1 {
		t.Fatalf("leaves = %v, want exactly one phx_leave", leaves)
	}
	if heartbeats < 1 {
		t.Fatalf("mock heartbeats = %d", heartbeats)
	}
}

func TestHeartbeatAckOverdueDegrades(t *testing.T) {
	mock := startMockPhoenix(t)
	mock.suppressHBReply = true
	errCh := make(chan error, 16)
	cfg := testConfig(mock.URL(), errCh)
	cfg.HeartbeatInterval = 60 * time.Millisecond
	client, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runDone := make(chan error, 1)
	go func() { runDone <- client.Run(ctx) }()

	waitFor(t, 5*time.Second, "degraded on overdue heartbeat ack", func() bool {
		st := client.Status()
		return st.Stats.Joins >= 1 && st.Stats.HeartbeatSent >= 2 && st.State == StateDegraded
	})
	cancel()
	select {
	case <-runDone:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return after cancel")
	}
}

func TestJoinRejectedReconnectsWithBackoff(t *testing.T) {
	mock := startMockPhoenix(t)
	mock.rejectJoin = true
	errCh := make(chan error, 64)
	client, err := New(testConfig(mock.URL(), errCh))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runDone := make(chan error, 1)
	go func() { runDone <- client.Run(ctx) }()

	waitFor(t, 5*time.Second, "repeated dials after join rejection", func() bool {
		return client.Status().Stats.Dials >= 3
	})
	if n := client.Status().Stats.Joins; n != 0 {
		t.Fatalf("joins = %d, want 0", n)
	}
	cancel()
	select {
	case <-runDone:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return after cancel")
	}
	joins, _, _ := mock.snapshot()
	if len(joins) < 3 {
		t.Fatalf("mock join attempts = %d, want >=3", len(joins))
	}
}

func TestDispatchOverflowSignalsReconciliation(t *testing.T) {
	mock := startMockPhoenix(t)
	var overflowCalls atomic.Int32
	mock.onFirstJoinScript = func(m *mockPhoenix, conn *wsConn, topic string) {
		time.Sleep(30 * time.Millisecond)
		for i := range 3 {
			msg := m.changeMessage(topic, "tasks", "INSERT",
				map[string]any{"id": i, "workspace_id": "ws-mock-1"}, m.subID("tasks"))
			if err := m.send(conn, msg); err != nil {
				return
			}
		}
	}
	errCh := make(chan error, 16)
	cfg := testConfig(mock.URL(), errCh)
	cfg.BufferSize = 1
	cfg.OnOverflow = func() { overflowCalls.Add(1) }
	client, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runDone := make(chan error, 1)
	go func() { runDone <- client.Run(ctx) }()

	// Nobody drains Events: buffer holds 1, the other 2 overflow without
	// stalling the read loop.
	waitFor(t, 5*time.Second, "dispatch overflow", func() bool {
		return client.Status().Stats.Overflow >= 2
	})
selects:
	for {
		select {
		case <-client.ReconcileRequired():
			break selects
		case <-time.After(2 * time.Second):
			t.Fatal("no reconciliation signal after overflow")
		}
	}
	if overflowCalls.Load() < 1 {
		t.Fatal("OnOverflow not called")
	}
	st := client.Status()
	if st.Stats.Dispatched != 1 {
		t.Fatalf("dispatched = %d, want 1 (buffer capacity)", st.Stats.Dispatched)
	}
	cancel()
	select {
	case <-runDone:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return after cancel")
	}
}

// TestSecondLayerRejections drives handleChange directly with hand-built
// payloads and asserts each rejection branch drops + counts the event
// without dispatching it.
func TestSecondLayerRejections(t *testing.T) {
	newClient := func() *Client {
		c, err := New(Config{
			WSURL:             "ws://127.0.0.1:1/realtime/v1/websocket",
			WorkspaceID:       "ws-mock-1",
			Tables:            []string{"tasks", "questions"},
			HeartbeatInterval: time.Second,
		})
		if err != nil {
			t.Fatal(err)
		}
		c.mu.Lock()
		c.subscriptionTables = map[int64]string{1000: "tasks", 1001: "questions"}
		c.mu.Unlock()
		return c
	}
	changePayload := func(table, typ string, record map[string]any, ids []int64) json.RawMessage {
		raw, _ := json.Marshal(map[string]any{
			"data": map[string]any{
				"type": typ, "schema": "public", "table": table,
				"record": record, "errors": nil,
				"commit_timestamp": "2026-12-19T18:04:32.633Z",
			},
			"ids": ids,
		})
		return raw
	}

	cases := []struct {
		name       string
		payload    json.RawMessage
		wantFilter int
		wantDispat int
	}{
		{
			name:       "table does not match subscription mapping",
			payload:    changePayload("questions", "INSERT", map[string]any{"id": 1, "workspace_id": "ws-mock-1"}, []int64{1000}),
			wantFilter: 1,
		},
		{
			name:       "workspace mismatch",
			payload:    changePayload("tasks", "INSERT", map[string]any{"id": 1, "workspace_id": "ws-other"}, []int64{1000}),
			wantFilter: 1,
		},
		{
			name:       "unknown subscription id",
			payload:    changePayload("tasks", "INSERT", map[string]any{"id": 1, "workspace_id": "ws-mock-1"}, []int64{9999}),
			wantFilter: 1,
		},
		{
			name:       "table not subscribed",
			payload:    changePayload("events", "INSERT", map[string]any{"id": 1, "workspace_id": "ws-mock-1"}, nil),
			wantFilter: 1,
		},
		{
			name:       "absent workspace on insert",
			payload:    changePayload("tasks", "INSERT", map[string]any{"id": 1}, []int64{1000}),
			wantFilter: 1,
		},
		{
			name:       "matching insert dispatched",
			payload:    changePayload("tasks", "INSERT", map[string]any{"id": 1, "workspace_id": "ws-mock-1"}, []int64{1000}),
			wantDispat: 1,
		},
		{
			name:       "absent workspace on delete dispatched",
			payload:    changePayload("tasks", "DELETE", map[string]any{"id": 1}, []int64{1000}),
			wantDispat: 1,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c := newClient()
			c.handleChange(Message{Topic: "realtime:ws-mock-1", Event: "postgres_changes", Payload: tc.payload})
			st := c.Status().Stats
			if st.FilteredOut != tc.wantFilter {
				t.Fatalf("filtered = %d, want %d", st.FilteredOut, tc.wantFilter)
			}
			if st.Dispatched != tc.wantDispat {
				t.Fatalf("dispatched = %d, want %d", st.Dispatched, tc.wantDispat)
			}
			if got := len(c.Events()); got != tc.wantDispat {
				t.Fatalf("events queued = %d, want %d", got, tc.wantDispat)
			}
		})
	}
}

func TestSystemErrorDegradesUntilRejoin(t *testing.T) {
	mock := startMockPhoenix(t)
	mock.onFirstJoinScript = func(m *mockPhoenix, conn *wsConn, topic string) {
		time.Sleep(30 * time.Millisecond)
		_ = m.send(conn, m.systemMessage(topic, "error", "slot unavailable"))
	}
	errCh := make(chan error, 16)
	cfg := testConfig(mock.URL(), errCh)
	cfg.HeartbeatInterval = 50 * time.Millisecond
	client, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runDone := make(chan error, 1)
	go func() { runDone <- client.Run(ctx) }()

	// Joined and heartbeat-acked, yet degraded: healthy requires a fresh
	// successful (re)join after a system error, not just heartbeat acks.
	waitFor(t, 5*time.Second, "degraded after system error despite heartbeat acks", func() bool {
		st := client.Status()
		return st.Stats.SystemErrors >= 1 && st.Stats.Joins >= 1 &&
			st.Stats.HeartbeatAcks >= 2 && st.State == StateDegraded
	})
	cancel()
	select {
	case <-runDone:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return after cancel")
	}
}

func TestReaderGoroutineTerminatesOnDropAndCancel(t *testing.T) {
	mock := startMockPhoenix(t)
	mock.onFirstJoinScript = func(m *mockPhoenix, conn *wsConn, topic string) {
		time.Sleep(50 * time.Millisecond)
		dropConn(conn)
	}
	errCh := make(chan error, 16)
	baseline := runtime.NumGoroutine()
	client, err := New(testConfig(mock.URL(), errCh))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)
	go func() { runDone <- client.Run(ctx) }()

	// Capture the first session's reader completion channel (recorded
	// before its join), then wait for the drop + rejoin.
	waitFor(t, 5*time.Second, "first join", func() bool {
		return client.Status().Stats.Joins >= 1 && client.lastReaderDone() != nil
	})
	firstDone := client.lastReaderDone()
	waitFor(t, 5*time.Second, "rejoin after drop", func() bool {
		return client.Status().Stats.Joins >= 2
	})
	select {
	case <-firstDone:
	case <-time.After(3 * time.Second):
		t.Fatal("first reader goroutine did not terminate after drop (leak)")
	}
	// The second session's reader must also terminate once Run returns
	// after cancel.
	secondDone := client.lastReaderDone()
	if secondDone == nil || secondDone == firstDone {
		t.Fatal("second session reader channel not recorded")
	}
	cancel()
	select {
	case <-runDone:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return after cancel")
	}
	select {
	case <-secondDone:
	case <-time.After(3 * time.Second):
		t.Fatal("reader goroutine did not terminate after cancel (leak)")
	}
	waitFor(t, 3*time.Second, "goroutine count back near baseline", func() bool {
		return runtime.NumGoroutine() <= baseline+4
	})
}

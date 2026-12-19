package delivery

import (
	"bufio"
	"context"
	"crypto/sha1" // WebSocket accept-key derivation mandates SHA-1 by protocol.
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"togethercode/daemon/internal/clock"
	"togethercode/daemon/internal/realtime"
)

// Minimal loopback Phoenix mock for the integration test: real
// WebSocket upgrade over TCP, phx_join -> phx_reply ok with
// subscription ids, heartbeat acks, scripted postgres_changes frames
// in the observed data-wrapped shape, phx_leave recording. It mirrors
// the realtime package's own mock pattern, reimplemented here because
// that mock is package-private test code.

type mockServer struct {
	ln   net.Listener
	srv  *http.Server
	mu   sync.Mutex
	subs map[string]int64
}

func startMockServer(t *testing.T) *mockServer {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	m := &mockServer{ln: ln, subs: map[string]int64{}}
	mux := http.NewServeMux()
	mux.HandleFunc("/realtime/v1/websocket", m.handleWS)
	m.srv = &http.Server{Handler: mux}
	go func() { _ = m.srv.Serve(ln) }()
	t.Cleanup(func() { _ = m.srv.Close(); _ = ln.Close() })
	return m
}

func (m *mockServer) url() string { return "ws://" + m.ln.Addr().String() + "/realtime/v1/websocket" }

func acceptKey(key string) string {
	sum := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")) // protocol-mandated GUID.
	return base64.StdEncoding.EncodeToString(sum[:])
}

func readFrame(r *bufio.Reader) (byte, []byte, error) {
	head := make([]byte, 2)
	if _, err := io.ReadFull(r, head); err != nil {
		return 0, nil, err
	}
	op := head[0] & 0x0f
	masked := head[1]&0x80 != 0
	length := uint64(head[1] & 0x7f)
	switch length {
	case 126:
		b := make([]byte, 2)
		if _, err := io.ReadFull(r, b); err != nil {
			return 0, nil, err
		}
		length = uint64(binary.BigEndian.Uint16(b))
	case 127:
		b := make([]byte, 8)
		if _, err := io.ReadFull(r, b); err != nil {
			return 0, nil, err
		}
		length = binary.BigEndian.Uint64(b)
	}
	var mask [4]byte
	if masked {
		if _, err := io.ReadFull(r, mask[:]); err != nil {
			return 0, nil, err
		}
	}
	payload := make([]byte, length)
	if _, err := io.ReadFull(r, payload); err != nil {
		return 0, nil, err
	}
	if masked {
		for i := range payload {
			payload[i] ^= mask[i%4]
		}
	}
	return op, payload, nil
}

func writeFrame(w io.Writer, op byte, payload []byte) error {
	head := []byte{0x80 | op}
	switch {
	case len(payload) < 126:
		head = append(head, byte(len(payload)))
	case len(payload) < 65536:
		head = append(head, 126, byte(len(payload)>>8), byte(len(payload)))
	default:
		head = append(head, 127)
		var b [8]byte
		binary.BigEndian.PutUint64(b[:], uint64(len(payload)))
		head = append(head, b[:]...)
	}
	if _, err := w.Write(head); err != nil {
		return err
	}
	_, err := w.Write(payload)
	return err
}

func (m *mockServer) handleWS(w http.ResponseWriter, r *http.Request) {
	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "no hijack", http.StatusInternalServerError)
		return
	}
	key := r.Header.Get("Sec-WebSocket-Key")
	if key == "" {
		http.Error(w, "missing key", http.StatusBadRequest)
		return
	}
	conn, brw, err := hj.Hijack()
	if err != nil {
		return
	}
	defer func() { _ = conn.Close() }()
	_, _ = fmt.Fprintf(brw, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", acceptKey(key))
	if err := brw.Flush(); err != nil {
		return
	}
	br := brw.Reader
	scripted := false
	for {
		op, payload, err := readFrame(br)
		if err != nil {
			return
		}
		switch op {
		case 8: // close
			return
		case 9: // ping -> pong
			_ = writeFrame(conn, 10, payload)
			continue
		case 1, 0, 2:
		default:
			continue
		}
		var msg realtime.Message
		if err := json.Unmarshal(payload, &msg); err != nil {
			continue
		}
		switch msg.Event {
		case "phx_join":
			var p struct {
				Config struct {
					PostgresChanges []realtime.PostgresChangeConfig `json:"postgres_changes"`
				} `json:"config"`
			}
			_ = json.Unmarshal(msg.Payload, &p)
			subs := make([]map[string]any, 0, len(p.Config.PostgresChanges))
			m.mu.Lock()
			for i, ch := range p.Config.PostgresChanges {
				id := int64(1000 + i)
				m.subs[ch.Table] = id
				subs = append(subs, map[string]any{"id": id, "event": ch.Event, "schema": ch.Schema, "table": ch.Table, "filter": ch.Filter})
			}
			m.mu.Unlock()
			resp, _ := json.Marshal(map[string]any{"postgres_changes": subs})
			replyPayload, _ := json.Marshal(map[string]any{"status": "ok", "response": json.RawMessage(resp)})
			reply := realtime.Message{Topic: msg.Topic, Event: "phx_reply", Payload: replyPayload, Ref: msg.Ref, JoinRef: msg.JoinRef}
			raw, _ := json.Marshal(reply)
			if err := writeFrame(conn, 1, raw); err != nil {
				return
			}
			if !scripted {
				scripted = true
				go m.script(conn, msg.Topic)
			}
		case "heartbeat":
			reply := realtime.Message{Topic: "phoenix", Event: "phx_reply", Payload: json.RawMessage(`{"status":"ok","response":{}}`), Ref: msg.Ref}
			raw, _ := json.Marshal(reply)
			if err := writeFrame(conn, 1, raw); err != nil {
				return
			}
		case "phx_leave":
			return
		}
	}
}

func (m *mockServer) subID(table string) int64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.subs[table]
}

func (m *mockServer) changeMessage(topic, table, typ string, record map[string]any) realtime.Message {
	data := map[string]any{
		"type": typ, "schema": "public", "table": table, "record": record,
		"columns":          []map[string]string{{"name": "id", "type": "int8"}, {"name": "workspace_id", "type": "text"}},
		"errors":           nil,
		"commit_timestamp": "2026-12-20T10:00:00Z",
	}
	payload, _ := json.Marshal(map[string]any{"data": data, "ids": []int64{m.subID(table)}})
	return realtime.Message{Topic: topic, Event: "postgres_changes", Payload: payload}
}

func (m *mockServer) script(conn net.Conn, topic string) {
	time.Sleep(30 * time.Millisecond)
	inboxRow := map[string]any{"id": 42, "workspace_id": "ws-int-1", "dedup_key": "dk-1", "message": "hi", "status": "pending"}
	frames := []realtime.Message{
		m.changeMessage(topic, "inbox", "INSERT", inboxRow),
		m.changeMessage(topic, "inbox", "INSERT", inboxRow), // Realtime redelivery of the same row
		m.changeMessage(topic, "events", "INSERT", map[string]any{
			"id": 7, "workspace_id": "ws-int-1", "event_id": "evt-9", "kind": "note.added",
			"payload": map[string]any{"text": "x"},
		}),
	}
	for _, fr := range frames {
		raw, _ := json.Marshal(fr)
		if err := writeFrame(conn, 1, raw); err != nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// TestRealtimeStreamIntoQueueOverLoopbackWebSocket drives the real
// realtime client against the loopback mock, drains its dispatch
// channel through Queue.Consume, and observes the delivery lifecycle:
// the redelivered inbox row collapses to one item, sequence order and
// ack behave, and shutdown stops both loops.
func TestRealtimeStreamIntoQueueOverLoopbackWebSocket(t *testing.T) {
	mock := startMockServer(t)
	f := clock.NewFake(time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC))
	q, err := New(Config{AckTimeout: 30 * time.Second, Clock: f})
	if err != nil {
		t.Fatal(err)
	}
	client, err := realtime.New(realtime.Config{
		WSURL:               mock.url(),
		WorkspaceID:         "ws-int-1",
		Tables:              []string{"inbox", "events"},
		HeartbeatInterval:   100 * time.Millisecond,
		ReconnectBackoffMin: 10 * time.Millisecond,
		ReconnectBackoffMax: 20 * time.Millisecond,
		RandFloat:           func() float64 { return 0 },
	})
	if err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runDone := make(chan error, 1)
	go func() { runDone <- client.Run(ctx) }()
	var reconciles int
	consumeDone := make(chan error, 1)
	go func() {
		consumeDone <- q.Consume(ctx, client.Events(), client.ReconcileRequired(),
			func() { reconciles++ }, nil)
	}()

	waitForQueue(t, "two unique items enqueued", func() bool {
		m := q.Metrics()
		return m.Enqueued == 2 && m.Duplicates == 1
	})
	if st := client.Status(); st.Stats.Dispatched < 3 {
		t.Fatalf("realtime dispatched = %d, want >= 3 frames (incl. redelivery)", st.Stats.Dispatched)
	}

	first, ok := q.Next()
	if !ok || first.EventID != "inbox:42" || first.Seq != 1 {
		t.Fatalf("first delivery = %+v ok=%v, want inbox:42 seq=1", first, ok)
	}
	if _, err := q.Ack(first.EventID); err != nil {
		t.Fatal(err)
	}
	second, ok := q.Next()
	if !ok || second.EventID != "evt-9" || second.Seq != 2 {
		t.Fatalf("second delivery = %+v ok=%v, want evt-9 seq=2", second, ok)
	}
	f.Advance(time.Hour)
	// The events item is unacked and past deadline: it retries as itself.
	// The acked inbox item must never be handed out again.
	retry, ok := q.Next()
	if !ok || retry.EventID != "evt-9" || retry.Attempts != 2 {
		t.Fatalf("retry delivery = %+v ok=%v, want evt-9 attempt 2 (acked inbox:42 never redelivers)", retry, ok)
	}
	if _, err := q.Ack(retry.EventID); err != nil {
		t.Fatal(err)
	}
	f.Advance(time.Hour)
	if _, ok := q.Next(); ok {
		t.Fatal("item redelivered after ack past timeout")
	}

	cancel()
	if err := <-runDone; !errors.Is(err, context.Canceled) {
		// Client.Run returns nil or ctx error depending on phase; the
		// lifecycle requirement is that it stops.
		if err != nil && !strings.Contains(err.Error(), "context") {
			t.Fatalf("client Run returned %v", err)
		}
	}
	if err := <-consumeDone; !errors.Is(err, context.Canceled) {
		t.Fatalf("Consume returned %v, want context.Canceled", err)
	}
}

func waitForQueue(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

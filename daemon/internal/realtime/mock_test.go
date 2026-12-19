package realtime

// Test-only loopback mock Phoenix server: real WebSocket upgrade over TCP,
// phx_join -> phx_reply ok (or error), heartbeat acks, scripted
// postgres_changes emissions, phx_leave recording, and forced drops.

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"sync"
)

type recordedJoin struct {
	Topic         string
	Ref           string
	Changes       []PostgresChangeConfig
	AccessTokenIn string // captured for assertions; never logged by the client
}

type mockPhoenix struct {
	ln  net.Listener
	srv *http.Server

	rejectJoin        bool
	suppressHBReply   bool
	onFirstJoinScript func(m *mockPhoenix, conn *wsConn, topic string)

	mu           sync.Mutex
	conns        int
	joins        []recordedJoin
	leaves       []string
	heartbeats   int
	subIDByTable map[string]int64
}

func startMockPhoenix(t testingT) *mockPhoenix {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	m := &mockPhoenix{ln: ln, subIDByTable: map[string]int64{}}
	mux := http.NewServeMux()
	mux.HandleFunc("/realtime/v1/websocket", m.handleWS)
	m.srv = &http.Server{Handler: mux}
	go func() { _ = m.srv.Serve(ln) }()
	t.Cleanup(m.Close)
	return m
}

type testingT interface {
	Helper()
	Fatal(args ...any)
	Cleanup(func())
}

func (m *mockPhoenix) URL() string {
	return "ws://" + m.ln.Addr().String() + "/realtime/v1/websocket"
}

func (m *mockPhoenix) Close() {
	_ = m.srv.Close()
	_ = m.ln.Close()
}

func (m *mockPhoenix) snapshot() (joins []recordedJoin, leaves []string, heartbeats int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]recordedJoin(nil), m.joins...),
		append([]string(nil), m.leaves...), m.heartbeats
}

func (m *mockPhoenix) handleWS(w http.ResponseWriter, r *http.Request) {
	conn, err := upgradeServer(w, r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	m.mu.Lock()
	m.conns++
	idx := m.conns
	m.mu.Unlock()
	defer func() { _ = conn.nc.Close() }()
	joinedTopic := ""
	for {
		op, payload, err := conn.ReadMessage()
		if err != nil {
			return
		}
		if op != opText {
			continue
		}
		var msg Message
		if err := json.Unmarshal(payload, &msg); err != nil {
			continue
		}
		switch msg.Event {
		case "phx_join":
			joinedTopic = msg.Topic
			rec, changes := decodeJoin(msg.Payload)
			rec.Topic, rec.Ref = msg.Topic, msg.Ref
			m.mu.Lock()
			m.joins = append(m.joins, rec)
			m.mu.Unlock()
			if m.rejectJoin {
				reply := Message{Topic: msg.Topic, Event: "phx_reply",
					Payload: json.RawMessage(`{"status":"error","response":{"error":"denied"}}`),
					Ref:     msg.Ref, JoinRef: msg.JoinRef}
				_ = m.send(conn, reply)
				continue
			}
			subs := make([]map[string]any, 0, len(changes))
			m.mu.Lock()
			for i, ch := range changes {
				id := int64(1000 + i)
				m.subIDByTable[ch.Table] = id
				subs = append(subs, map[string]any{
					"id": id, "event": ch.Event, "schema": ch.Schema,
					"table": ch.Table, "filter": ch.Filter,
				})
			}
			m.mu.Unlock()
			resp, _ := json.Marshal(map[string]any{"postgres_changes": subs})
			payloadRaw, _ := json.Marshal(map[string]any{"status": "ok", "response": json.RawMessage(resp)})
			reply := Message{Topic: msg.Topic, Event: "phx_reply", Payload: payloadRaw,
				Ref: msg.Ref, JoinRef: msg.JoinRef}
			if err := m.send(conn, reply); err != nil {
				return
			}
			if idx == 1 && m.onFirstJoinScript != nil {
				go m.onFirstJoinScript(m, conn, joinedTopic)
			}
		case "heartbeat":
			m.mu.Lock()
			m.heartbeats++
			m.mu.Unlock()
			if m.suppressHBReply {
				continue
			}
			reply := Message{Topic: "phoenix", Event: "phx_reply",
				Payload: json.RawMessage(`{"status":"ok","response":{}}`), Ref: msg.Ref}
			if err := m.send(conn, reply); err != nil {
				return
			}
		case "phx_leave":
			m.mu.Lock()
			m.leaves = append(m.leaves, msg.Topic)
			m.mu.Unlock()
			return
		}
	}
}

func decodeJoin(payload json.RawMessage) (recordedJoin, []PostgresChangeConfig) {
	var p struct {
		Config struct {
			PostgresChanges []PostgresChangeConfig `json:"postgres_changes"`
		} `json:"config"`
		AccessToken string `json:"access_token"`
	}
	_ = json.Unmarshal(payload, &p)
	return recordedJoin{Changes: p.Config.PostgresChanges, AccessTokenIn: p.AccessToken},
		p.Config.PostgresChanges
}

func (m *mockPhoenix) send(conn *wsConn, msg Message) error {
	raw, err := json.Marshal(msg)
	if err != nil {
		return fmt.Errorf("marshal mock message: %w", err)
	}
	return conn.SendText(string(raw))
}

func (m *mockPhoenix) subID(table string) int64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.subIDByTable[table]
}

// changeMessage builds a postgres_changes message in the observed live
// data-wrapped shape.
func (m *mockPhoenix) changeMessage(topic, table, changeType string, record map[string]any, subID int64) Message {
	return m.changeMessageErrs(topic, table, changeType, record, subID, nil)
}

func (m *mockPhoenix) changeMessageErrs(topic, table, changeType string, record map[string]any, subID int64, errs json.RawMessage) Message {
	if errs == nil {
		errs = json.RawMessage("null")
	}
	data := map[string]any{
		"type":             changeType,
		"schema":           "public",
		"table":            table,
		"record":           record,
		"columns":          []map[string]string{{"name": "id", "type": "int8"}, {"name": "workspace_id", "type": "text"}},
		"errors":           errs,
		"commit_timestamp": "2026-12-19T18:04:32.633Z",
	}
	payload, _ := json.Marshal(map[string]any{
		"data": data,
		"ids":  []int64{subID},
	})
	return Message{Topic: topic, Event: "postgres_changes", Payload: payload}
}

func (m *mockPhoenix) systemMessage(topic, status, message string) Message {
	payload, _ := json.Marshal(map[string]any{
		"status": status, "message": message,
		"extension": "postgres_changes", "channel": "daemon",
	})
	return Message{Topic: topic, Event: "system", Payload: payload}
}

// dropFirstConn abruptly closes conn 1 (close frame + abort) like a
// network drop.
func dropConn(conn *wsConn) {
	_ = conn.SendCloseFrame()
	conn.Abort()
}

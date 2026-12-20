package transport_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"togethercode/daemon/internal/delivery"
	"togethercode/daemon/internal/transport"
)

// fakeToken is a test-only credential. No assertion may ever observe
// it in a log buffer or response body beyond the request that sent it.
const fakeToken = "test-token-value-that-must-never-appear-in-logs-0123456789"

const wrongToken = "wrong-token-value-xyz-9876543210"

type recordingPersister struct {
	mu    sync.Mutex
	items []delivery.Item
	err   error
}

func (p *recordingPersister) PersistAck(_ context.Context, item delivery.Item) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.items = append(p.items, item)
	return p.err
}

func (p *recordingPersister) calls() []delivery.Item {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]delivery.Item(nil), p.items...)
}

func newTestQueue(t *testing.T) *delivery.Queue {
	t.Helper()
	q, err := delivery.New(delivery.Config{})
	if err != nil {
		t.Fatalf("delivery.New: %v", err)
	}
	return q
}

func newTestServer(t *testing.T, q *delivery.Queue, cfg transport.Config) (*transport.Server, *httptest.Server) {
	t.Helper()
	cfg.Token = fakeToken
	cfg.Queue = q
	if cfg.PollTimeout == 0 {
		cfg.PollTimeout = 350 * time.Millisecond
	}
	srv, err := transport.New(cfg)
	if err != nil {
		t.Fatalf("transport.New: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	t.Cleanup(srv.Close)
	return srv, ts
}

// requestJSON is the goroutine-safe core; doJSON adds test failure.
func requestJSON(method, url, token string, body any) (int, []byte, error) {
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return 0, nil, err
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, url, reader)
	if err != nil {
		return 0, nil, err
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return 0, nil, err
	}
	return resp.StatusCode, raw, nil
}

func doJSON(t *testing.T, method, url, token string, body any) (int, []byte) {
	t.Helper()
	status, raw, err := requestJSON(method, url, token, body)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	return status, raw
}

func register(t *testing.T, base, sessionID, role string) {
	t.Helper()
	status, raw := doJSON(t, http.MethodPost, base+"/sessions/register", fakeToken, map[string]string{
		"session_id": sessionID,
		"role":       role,
	})
	if status != http.StatusOK {
		t.Fatalf("register %s/%s: status %d body %s", sessionID, role, status, raw)
	}
}

func enqueueMessage(t *testing.T, q *delivery.Queue, eventID, kind string, payload string) delivery.Item {
	t.Helper()
	item, inserted, err := q.Enqueue(delivery.EnqueueInput{
		EventID: eventID,
		Kind:    kind,
		Payload: json.RawMessage(payload),
	})
	if err != nil {
		t.Fatalf("enqueue: %v", err)
	}
	if !inserted {
		t.Fatalf("enqueue %s: not inserted", eventID)
	}
	return item
}

type pollResult struct {
	Messages []map[string]json.RawMessage `json:"messages"`
	TimedOut bool                         `json:"timed_out"`
}

func poll(t *testing.T, base, sessionID string) (pollResult, time.Duration) {
	t.Helper()
	start := time.Now()
	status, raw := doJSON(t, http.MethodPost, base+"/messages/poll", fakeToken, map[string]string{
		"session_id": sessionID,
	})
	elapsed := time.Since(start)
	if status != http.StatusOK {
		t.Fatalf("poll %s: status %d body %s", sessionID, status, raw)
	}
	var res pollResult
	if err := json.Unmarshal(raw, &res); err != nil {
		t.Fatalf("poll %s: decode %v: %s", sessionID, err, raw)
	}
	return res, elapsed
}

func TestEveryEndpointRequiresToken(t *testing.T) {
	_, ts := newTestServer(t, newTestQueue(t), transport.Config{})
	cases := []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodPost, "/sessions/register", map[string]string{"session_id": "s1", "role": "main"}},
		{http.MethodPost, "/sessions/unregister", map[string]string{"session_id": "s1"}},
		{http.MethodPost, "/messages/poll", map[string]string{"session_id": "s1"}},
		{http.MethodPost, "/messages/ack", map[string]string{"event_id": "e1"}},
		{http.MethodGet, "/health", nil},
	}
	for _, tc := range cases {
		for _, tok := range []string{"", wrongToken} {
			status, raw := doJSON(t, tc.method, ts.URL+tc.path, tok, tc.body)
			if status != http.StatusUnauthorized {
				t.Errorf("%s %s token=%q: status %d, want 401 (body %s)", tc.method, tc.path, tok, status, raw)
			}
			if strings.Contains(string(raw), fakeToken) || strings.Contains(string(raw), wrongToken) {
				t.Errorf("%s %s: 401 body leaks a token value: %s", tc.method, tc.path, raw)
			}
			if strings.Contains(string(raw), "token") && tok == wrongToken && !strings.Contains(string(raw), `"error":"unauthorized"`) {
				t.Errorf("%s %s: 401 body must stay generic: %s", tc.method, tc.path, raw)
			}
		}
	}
	status, raw := doJSON(t, http.MethodGet, ts.URL+"/health", fakeToken, nil)
	if status != http.StatusOK {
		t.Errorf("health with token: status %d body %s, want 200", status, raw)
	}
}

func TestMainReceivesQueuedMessagePromptlyWithExactEnvelope(t *testing.T) {
	q := newTestQueue(t)
	_, ts := newTestServer(t, q, transport.Config{})
	register(t, ts.URL, "main-1", "main")
	item := enqueueMessage(t, q, "evt-1", "inbox:insert", `{"message":"hello owner"}`)

	res, elapsed := poll(t, ts.URL, "main-1")
	if elapsed >= 300*time.Millisecond {
		t.Errorf("main poll took %v; queued message should arrive promptly within the 350ms hold", elapsed)
	}
	if res.TimedOut || len(res.Messages) != 1 {
		t.Fatalf("main poll = %+v, want exactly one message", res)
	}
	keys := map[string]bool{}
	for k := range res.Messages[0] {
		keys[k] = true
	}
	for _, want := range []string{"seq", "event_id", "kind", "payload"} {
		if !keys[want] {
			t.Errorf("envelope missing key %q (keys %v)", want, keys)
		}
	}
	if len(keys) != 4 {
		t.Errorf("envelope keys = %v, want exactly {seq,event_id,kind,payload}", keys)
	}
	var env struct {
		Seq     uint64         `json:"seq"`
		EventID string         `json:"event_id"`
		Kind    string         `json:"kind"`
		Payload map[string]any `json:"payload"`
	}
	raw, _ := json.Marshal(res.Messages[0])
	if err := json.Unmarshal(raw, &env); err != nil {
		t.Fatalf("decode envelope: %v", err)
	}
	if env.Seq != item.Seq || env.EventID != "evt-1" || env.Kind != "inbox:insert" || env.Payload["message"] != "hello owner" {
		t.Errorf("envelope = %+v, want seq=%d event_id=evt-1 kind=inbox:insert payload message", env, item.Seq)
	}
	got, ok := q.Get("evt-1")
	if !ok || got.State != delivery.StateDelivered {
		t.Errorf("queue item after poll = %+v ok=%v, want delivered", got, ok)
	}
}

func TestSubagentAndUnknownGetEmptyAtTimeout(t *testing.T) {
	q := newTestQueue(t)
	_, ts := newTestServer(t, q, transport.Config{})
	register(t, ts.URL, "main-1", "main")
	register(t, ts.URL, "sub-1", "subagent")
	enqueueMessage(t, q, "evt-secret", "inbox:insert", `{"message":"owner only"}`)

	for _, sid := range []string{"sub-1", "never-registered"} {
		res, elapsed := poll(t, ts.URL, sid)
		if !res.TimedOut || len(res.Messages) != 0 {
			t.Errorf("poll %s = %+v, want empty timed_out", sid, res)
		}
		if elapsed < 250*time.Millisecond {
			t.Errorf("poll %s returned after %v, want it held to the configured window (~350ms)", sid, elapsed)
		}
		if elapsed > 3*time.Second {
			t.Errorf("poll %s took %v, beyond a sane bound around the configured window", sid, elapsed)
		}
	}
	// Nothing leaked and nothing lost: the main session still gets it.
	res, _ := poll(t, ts.URL, "main-1")
	if len(res.Messages) != 1 {
		t.Fatalf("main poll after subagent/unknown = %+v, want the queued message", res)
	}
}

func TestContextCancelReleasesWaitAndKeepsMessage(t *testing.T) {
	q := newTestQueue(t)
	_, ts := newTestServer(t, q, transport.Config{})
	register(t, ts.URL, "main-1", "main")
	enqueueMessage(t, q, "evt-cancel", "inbox:insert", `{"message":"still mine"}`)

	// Drain it first so the next poll genuinely waits, then cancel.
	res, _ := poll(t, ts.URL, "main-1")
	if len(res.Messages) != 1 {
		t.Fatalf("setup poll = %+v, want one message", res)
	}
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(60 * time.Millisecond)
		cancel()
	}()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/messages/poll", strings.NewReader(`{"session_id":"main-1"}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+fakeToken)
	req.Header.Set("Content-Type", "application/json")
	start := time.Now()
	resp, err := http.DefaultClient.Do(req)
	elapsed := time.Since(start)
	if err == nil {
		_ = resp.Body.Close()
		t.Fatalf("cancelled poll unexpectedly succeeded")
	}
	if elapsed >= 300*time.Millisecond {
		t.Errorf("cancelled poll took %v to release, want released well before the 350ms hold", elapsed)
	}
	// The delivered-but-unacked message is not lost: after the queue
	// ack timeout it would redeliver; here simply assert state kept.
	got, ok := q.Get("evt-cancel")
	if !ok || got.State != delivery.StateDelivered || got.EventID != "evt-cancel" {
		t.Errorf("item after cancel = %+v ok=%v, want delivered evt-cancel retained", got, ok)
	}
}

func TestConcurrentPollsNoDuplicateNoLost(t *testing.T) {
	q := newTestQueue(t)
	_, ts := newTestServer(t, q, transport.Config{PollTimeout: 600 * time.Millisecond})
	register(t, ts.URL, "main-1", "main")
	want := map[string]bool{}
	for i := range 5 {
		id := fmt.Sprintf("evt-%d", i)
		want[id] = true
		enqueueMessage(t, q, id, "inbox:insert", `{"message":"bulk"}`)
	}
	type outcome struct {
		ids []string
	}
	results := make(chan outcome, 8)
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			status, raw, err := requestJSON(http.MethodPost, ts.URL+"/messages/poll", fakeToken, map[string]string{"session_id": "main-1"})
			if err != nil || status != http.StatusOK {
				results <- outcome{}
				return
			}
			var res pollResult
			if err := json.Unmarshal(raw, &res); err != nil {
				results <- outcome{}
				return
			}
			out := outcome{}
			for _, m := range res.Messages {
				var env struct {
					EventID string `json:"event_id"`
				}
				rawMsg, _ := json.Marshal(m)
				if err := json.Unmarshal(rawMsg, &env); err == nil {
					out.ids = append(out.ids, env.EventID)
				}
			}
			results <- out
		}()
	}
	wg.Wait()
	close(results)
	seen := map[string]int{}
	total := 0
	for r := range results {
		for _, id := range r.ids {
			seen[id]++
			total++
		}
	}
	if total != 5 {
		t.Errorf("concurrent polls delivered %d messages total, want 5 (seen %v)", total, seen)
	}
	for id := range want {
		if seen[id] != 1 {
			t.Errorf("event %s delivered %d times across concurrent polls, want exactly 1", id, seen[id])
		}
	}
}

func TestAckTransitionsStateAndPersistsOnce(t *testing.T) {
	q := newTestQueue(t)
	persister := &recordingPersister{}
	_, ts := newTestServer(t, q, transport.Config{AckPersister: persister})
	register(t, ts.URL, "main-1", "main")
	enqueueMessage(t, q, "evt-ack", "inbox:insert", `{"message":"ack me"}`)
	res, _ := poll(t, ts.URL, "main-1")
	if len(res.Messages) != 1 {
		t.Fatalf("setup poll = %+v, want one message", res)
	}
	status, raw := doJSON(t, http.MethodPost, ts.URL+"/messages/ack", fakeToken, map[string]string{"event_id": "evt-ack"})
	if status != http.StatusOK {
		t.Fatalf("ack: status %d body %s", status, raw)
	}
	var acked struct {
		EventID string `json:"event_id"`
		State   string `json:"state"`
	}
	if err := json.Unmarshal(raw, &acked); err != nil || acked.EventID != "evt-ack" || acked.State != delivery.StateAcked {
		t.Errorf("ack response = %s err=%v, want evt-ack/acked", raw, err)
	}
	got, _ := q.Get("evt-ack")
	if got.State != delivery.StateAcked {
		t.Errorf("queue state = %q, want acked", got.State)
	}
	calls := persister.calls()
	if len(calls) != 1 || calls[0].EventID != "evt-ack" {
		t.Fatalf("persister calls = %+v, want exactly the evt-ack item once", calls)
	}
	// Idempotent re-ack: 200 again, no second persist.
	status, _ = doJSON(t, http.MethodPost, ts.URL+"/messages/ack", fakeToken, map[string]string{"event_id": "evt-ack"})
	if status != http.StatusOK || len(persister.calls()) != 1 {
		t.Errorf("re-ack status=%d persister calls=%d, want 200/1", status, len(persister.calls()))
	}
	status, _ = doJSON(t, http.MethodPost, ts.URL+"/messages/ack", fakeToken, map[string]string{"event_id": "no-such-event"})
	if status != http.StatusNotFound {
		t.Errorf("ack unknown: status %d, want 404", status)
	}
	// Acked items never redeliver to a later poll.
	res, _ = poll(t, ts.URL, "main-1")
	if len(res.Messages) != 0 {
		t.Errorf("poll after ack = %+v, want empty", res)
	}
}

func TestAckPersistenceFailureLeavesQueueUnacked(t *testing.T) {
	q := newTestQueue(t)
	persister := &recordingPersister{err: fmt.Errorf("mock persistence outage")}
	_, ts := newTestServer(t, q, transport.Config{AckPersister: persister})
	register(t, ts.URL, "main-1", "main")
	enqueueMessage(t, q, "evt-ackfail", "inbox:insert", `{"message":"ack me"}`)
	res, _ := poll(t, ts.URL, "main-1")
	if len(res.Messages) != 1 {
		t.Fatalf("setup poll = %+v, want one message", res)
	}
	status, _ := doJSON(t, http.MethodPost, ts.URL+"/messages/ack", fakeToken, map[string]string{"event_id": "evt-ackfail"})
	if status != http.StatusBadGateway {
		t.Errorf("ack with failing persister: status %d, want 502", status)
	}
	got, _ := q.Get("evt-ackfail")
	if got.State == delivery.StateAcked {
		t.Errorf("queue state acked despite persistence failure; want untouched delivered")
	}
}

func TestReregisterMainSupersedesPrevious(t *testing.T) {
	q := newTestQueue(t)
	_, ts := newTestServer(t, q, transport.Config{})
	register(t, ts.URL, "main-old", "main")
	enqueueMessage(t, q, "evt-rereg", "inbox:insert", `{"message":"for current main"}`)
	// Reconnect after /new: a fresh session id registers as main.
	register(t, ts.URL, "main-new", "main")
	res, _ := poll(t, ts.URL, "main-old")
	if len(res.Messages) != 0 {
		t.Errorf("superseded main poll = %+v, want empty (zero leak)", res)
	}
	res, _ = poll(t, ts.URL, "main-new")
	if len(res.Messages) != 1 {
		t.Errorf("current main poll = %+v, want the queued message", res)
	}
}

func TestUnregisterMainStopsEligibility(t *testing.T) {
	q := newTestQueue(t)
	_, ts := newTestServer(t, q, transport.Config{})
	register(t, ts.URL, "main-1", "main")
	enqueueMessage(t, q, "evt-unreg", "inbox:insert", `{"message":"still queued"}`)
	status, raw := doJSON(t, http.MethodPost, ts.URL+"/sessions/unregister", fakeToken, map[string]string{"session_id": "main-1"})
	if status != http.StatusOK {
		t.Fatalf("unregister: status %d body %s", status, raw)
	}
	res, _ := poll(t, ts.URL, "main-1")
	if len(res.Messages) != 0 || !res.TimedOut {
		t.Errorf("poll after unregister = %+v, want empty timed_out", res)
	}
}

func TestRegistrationValidation(t *testing.T) {
	_, ts := newTestServer(t, newTestQueue(t), transport.Config{})
	for name, body := range map[string]map[string]string{
		"bad role":      {"session_id": "s1", "role": "owner"},
		"empty session": {"session_id": "", "role": "main"},
		"missing role":  {"session_id": "s1"},
	} {
		status, _ := doJSON(t, http.MethodPost, ts.URL+"/sessions/register", fakeToken, body)
		if status != http.StatusBadRequest {
			t.Errorf("%s: status %d, want 400", name, status)
		}
	}
	status, _ := doJSON(t, http.MethodPost, ts.URL+"/messages/poll", fakeToken, map[string]string{})
	if status != http.StatusBadRequest {
		t.Errorf("poll without session_id: status %d, want 400", status)
	}
}

func TestNonLoopbackBindRefused(t *testing.T) {
	for _, addr := range []string{"0.0.0.0:18765", "192.168.1.10:18765", ":18765", "localhost:18765", "example.com:18765"} {
		if err := transport.ValidateListenAddr(addr); err == nil {
			t.Errorf("ValidateListenAddr(%q) = nil, want refusal", addr)
		}
		if _, err := transport.Listen(addr); err == nil {
			t.Errorf("Listen(%q) succeeded, want refusal", addr)
		}
	}
	if err := transport.ValidateListenAddr("127.0.0.1:18765"); err != nil {
		t.Errorf("ValidateListenAddr(loopback) = %v, want nil", err)
	}
	// Even a pre-bound wildcard listener is refused by Serve.
	srv, err := transport.New(transport.Config{Token: fakeToken, Queue: newTestQueue(t)})
	if err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp", "0.0.0.0:0")
	if err != nil {
		t.Skipf("wildcard listen unavailable: %v", err)
	}
	if err := srv.Serve(listener); err == nil {
		t.Error("Serve on 0.0.0.0 listener = nil, want refusal")
	}
}

func TestDiscoveryFileWrittenWithoutTokenValue(t *testing.T) {
	dir := t.TempDir()
	discoveryPath := filepath.Join(dir, "endpoint.json")
	tokenPath := filepath.Join(dir, "token")
	srv, err := transport.New(transport.Config{
		Token:         fakeToken,
		Queue:         newTestQueue(t),
		DiscoveryPath: discoveryPath,
		TokenPath:     tokenPath,
		WorkspaceID:   "ws-discovery",
	})
	if err != nil {
		t.Fatal(err)
	}
	listener, err := transport.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	serveErr := make(chan error, 1)
	go func() { serveErr <- srv.Serve(listener) }()
	t.Cleanup(func() { srv.Close() })

	deadline := time.Now().Add(3 * time.Second)
	var raw []byte
	for time.Now().Before(deadline) {
		raw, err = os.ReadFile(discoveryPath)
		if err == nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err != nil {
		t.Fatalf("discovery file never appeared: %v", err)
	}
	var disc transport.Discovery
	if err := json.Unmarshal(raw, &disc); err != nil {
		t.Fatalf("discovery decode: %v (%s)", err, raw)
	}
	if disc.ListenAddr != listener.Addr().String() {
		t.Errorf("discovery listen_addr = %q, want bound %q", disc.ListenAddr, listener.Addr().String())
	}
	if disc.BaseURL != "http://"+listener.Addr().String() {
		t.Errorf("discovery base_url = %q", disc.BaseURL)
	}
	if disc.TokenFile != tokenPath || disc.WorkspaceID != "ws-discovery" {
		t.Errorf("discovery = %+v, want token_file/workspace recorded", disc)
	}
	if strings.Contains(string(raw), fakeToken) {
		t.Error("discovery file contains the token value")
	}
	if info, err := os.Stat(discoveryPath); err == nil {
		t.Logf("discovery file mode %v (platform semantics vary)", info.Mode().Perm())
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := srv.Shutdown(ctx); err != nil {
		t.Fatalf("shutdown: %v", err)
	}
	if err := <-serveErr; err != nil {
		t.Errorf("Serve after Shutdown = %v, want nil", err)
	}
	if _, err := os.Stat(discoveryPath); !os.IsNotExist(err) {
		t.Errorf("discovery file after shutdown: stat err = %v, want not-exist", err)
	}
}

func TestShutdownReleasesInFlightPoll(t *testing.T) {
	srv, ts := newTestServer(t, newTestQueue(t), transport.Config{PollTimeout: 30 * time.Second})
	register(t, ts.URL, "main-1", "main")
	done := make(chan pollResult, 1)
	go func() {
		_, raw, _ := requestJSON(http.MethodPost, ts.URL+"/messages/poll", fakeToken, map[string]string{"session_id": "main-1"})
		var res pollResult
		_ = json.Unmarshal(raw, &res)
		done <- res
	}()
	time.Sleep(100 * time.Millisecond)
	srv.Close()
	select {
	case res := <-done:
		if len(res.Messages) != 0 || !res.TimedOut {
			t.Errorf("poll released by shutdown = %+v, want empty timed_out", res)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("in-flight poll was not released by server shutdown within 2s")
	}
}

// A main session superseded while its poll is held must receive
// nothing more: the held poll answers empty timed_out without
// consuming the queue, and the new main receives the envelope.
func TestSupersededMidHoldPollReceivesNothing(t *testing.T) {
	q := newTestQueue(t)
	_, ts := newTestServer(t, q, transport.Config{PollTimeout: 5 * time.Second})
	register(t, ts.URL, "main-1", "main")

	type outcome struct {
		res pollResult
		err error
	}
	done := make(chan outcome, 1)
	go func() {
		status, raw, err := requestJSON(http.MethodPost, ts.URL+"/messages/poll", fakeToken, map[string]string{"session_id": "main-1"})
		if err != nil {
			done <- outcome{err: err}
			return
		}
		if status != http.StatusOK {
			done <- outcome{err: fmt.Errorf("poll status %d body %s", status, raw)}
			return
		}
		var res pollResult
		if err := json.Unmarshal(raw, &res); err != nil {
			done <- outcome{err: err}
			return
		}
		done <- outcome{res: res}
	}()

	// Let the poll settle into its hold with an empty queue, then
	// supersede main-1 and only then enqueue the fixture: any
	// delivery to the held poll would be post-supersession leakage.
	time.Sleep(150 * time.Millisecond)
	register(t, ts.URL, "main-2", "main")
	enqueueMessage(t, q, "evt-superseded", "inbox:insert", `{"message":"for current main"}`)

	select {
	case out := <-done:
		if out.err != nil {
			t.Fatalf("held poll errored: %v", out.err)
		}
		if len(out.res.Messages) != 0 || !out.res.TimedOut {
			t.Fatalf("superseded held poll = %+v, want empty timed_out (no leaked envelope)", out.res)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("held poll was not released after supersession within 2s")
	}

	// The stale poll must not have consumed the item: the current
	// main receives the same envelope identity.
	res, _ := poll(t, ts.URL, "main-2")
	if len(res.Messages) != 1 {
		t.Fatalf("current main poll = %+v, want the single queued envelope", res)
	}
	var env struct {
		EventID string `json:"event_id"`
		Kind    string `json:"kind"`
	}
	rawEnv, err := json.Marshal(res.Messages[0])
	if err != nil {
		t.Fatalf("re-marshal envelope: %v", err)
	}
	if err := json.Unmarshal(rawEnv, &env); err != nil {
		t.Fatalf("decode envelope: %v", err)
	}
	if env.EventID != "evt-superseded" || env.Kind != "inbox:insert" {
		t.Errorf("current main envelope = %+v, want evt-superseded/inbox:insert unconsumed", env)
	}
}

func TestFakeTokenNeverAppearsInLogs(t *testing.T) {
	var buf bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&buf, nil))
	q := newTestQueue(t)
	persister := &recordingPersister{err: fmt.Errorf("mock persistence outage")}
	_, ts := newTestServer(t, q, transport.Config{Logger: logger, AckPersister: persister})
	doJSON(t, http.MethodPost, ts.URL+"/sessions/register", wrongToken, map[string]string{"session_id": "s1", "role": "main"})
	doJSON(t, http.MethodPost, ts.URL+"/sessions/register", "", map[string]string{"session_id": "s1", "role": "main"})
	register(t, ts.URL, "main-1", "main")
	enqueueMessage(t, q, "evt-logcheck", "inbox:insert", `{"message":"log check"}`)
	poll(t, ts.URL, "main-1")
	doJSON(t, http.MethodPost, ts.URL+"/messages/ack", fakeToken, map[string]string{"event_id": "evt-logcheck"})
	logs := buf.String()
	if strings.Contains(logs, fakeToken) {
		t.Error("transport logs contain the valid token value")
	}
	if strings.Contains(logs, wrongToken) {
		t.Error("transport logs contain the wrong token value")
	}
}

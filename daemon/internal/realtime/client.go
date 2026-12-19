package realtime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Connection states reported to health and fallback switching.
const (
	StateHealthy  = "healthy"
	StateDegraded = "degraded"
	StateDown     = "down"
)

// Config configures a Client. Secrets (APIKey, AccessToken) are placed
// only in the dial URL / join payload and are never logged.
type Config struct {
	// WSURL, when set, is dialed as-is (used against a loopback mock).
	// Otherwise it is derived from SupabaseURL + APIKey.
	WSURL       string
	SupabaseURL string
	APIKey      string
	// AccessToken is an optional short-lived scoped token supplied by
	// the caller via config. It is never minted here and never logged.
	AccessToken string
	WorkspaceID string
	// TopicSuffix defaults to WorkspaceID.
	TopicSuffix string
	Schema      string   // default "public"
	Tables      []string // default DefaultTables

	HeartbeatInterval   time.Duration // default 15s, must be <= 25s
	ReconnectBackoffMin time.Duration // default 1s
	ReconnectBackoffMax time.Duration // default 30s
	BufferSize          int           // dispatch buffer, default 64

	RandFloat func() float64
	Now       func() time.Time
	Logger    *slog.Logger

	// OnError, when set, receives typed errors (change errors, system
	// errors, parse errors). It must not block.
	OnError func(error)
	// OnOverflow, when set, runs when the bounded dispatch buffer is
	// full and an event is dropped in favour of reconciliation. It must
	// not block.
	OnOverflow func()
}

// Stats are cumulative subscriber counters.
type Stats struct {
	Dials         int
	Joins         int
	HeartbeatSent int
	HeartbeatAcks int
	Dispatched    int
	FilteredOut   int
	Overflow      int
	ChangeErrors  int
	SystemErrors  int
	ParseErrors   int
	Reconnects    int
}

// Status is a point-in-time snapshot for health / fallback decisions.
type Status struct {
	State               string
	Since               time.Time
	ConnectedAt         time.Time
	JoinedAt            time.Time
	LastHeartbeatSentAt time.Time
	LastHeartbeatAckAt  time.Time
	LastEventAt         time.Time
	LastError           string
	LastErrorAt         time.Time
	Stats               Stats
}

var identifierPattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// Client is a reconnecting Realtime subscriber for one workspace.
type Client struct {
	wsURL         string
	topicSuffix   string
	workspaceID   string
	accessToken   string
	subscriptions []PostgresChangeConfig
	tables        map[string]bool
	heartbeat     time.Duration
	backoffMin    time.Duration
	backoffMax    time.Duration
	randFloat     func() float64
	now           func() time.Time
	logger        *slog.Logger
	onError       func(error)
	onOverflow    func()

	events    chan ChangeEvent
	reconcile chan struct{}

	refCtr atomic.Int64

	sessionJoined atomic.Bool

	mu                 sync.Mutex
	state              string
	since              time.Time
	connectedAt        time.Time
	joinedAt           time.Time
	lastHeartbeatSent  time.Time
	lastHeartbeatAck   time.Time
	lastEventAt        time.Time
	lastError          string
	lastErrorAt        time.Time
	joined             bool
	systemError        bool
	readerDone         chan struct{}
	pendingHeartbeats  map[string]time.Time
	subscriptionTables map[int64]string
	stats              Stats
}

// New validates cfg and builds a Client. No network I/O happens here.
func New(cfg Config) (*Client, error) {
	cfg.WorkspaceID = strings.TrimSpace(cfg.WorkspaceID)
	if cfg.WorkspaceID == "" {
		return nil, fmt.Errorf("realtime: workspace_id is required: %w", errInvalidConfig)
	}
	if cfg.Schema == "" {
		cfg.Schema = "public"
	}
	if !identifierPattern.MatchString(cfg.Schema) {
		return nil, fmt.Errorf("realtime: schema %q is not a plain identifier: %w", cfg.Schema, errInvalidConfig)
	}
	tables := cfg.Tables
	if len(tables) == 0 {
		tables = append([]string(nil), DefaultTables...)
	}
	seen := map[string]bool{}
	var uniq []string
	for _, table := range tables {
		table = strings.TrimSpace(table)
		if !identifierPattern.MatchString(table) {
			return nil, fmt.Errorf("realtime: table %q is not a plain identifier: %w", table, errInvalidConfig)
		}
		if !seen[table] {
			seen[table] = true
			uniq = append(uniq, table)
		}
	}
	if len(uniq) == 0 {
		return nil, fmt.Errorf("realtime: no subscribed tables: %w", errInvalidConfig)
	}
	subscriptions, err := SubscriptionsFor(cfg.WorkspaceID, cfg.Schema, uniq)
	if err != nil {
		return nil, err
	}

	topicSuffix := strings.TrimSpace(cfg.TopicSuffix)
	if topicSuffix == "" {
		topicSuffix = cfg.WorkspaceID
	}
	if strings.ContainsAny(topicSuffix, " \t\r\n:") {
		return nil, fmt.Errorf("realtime: topic suffix contains invalid characters: %w", errInvalidConfig)
	}

	heartbeat := cfg.HeartbeatInterval
	if heartbeat <= 0 {
		heartbeat = DefaultHeartbeatInterval
	}
	if heartbeat > MaxHeartbeatInterval {
		return nil, fmt.Errorf("realtime: heartbeat_interval %s exceeds the 25s protocol maximum: %w", heartbeat, errInvalidConfig)
	}
	backoffMin := cfg.ReconnectBackoffMin
	if backoffMin <= 0 {
		backoffMin = DefaultBackoffMin
	}
	backoffMax := cfg.ReconnectBackoffMax
	if backoffMax <= 0 {
		backoffMax = DefaultBackoffMax
	}
	if backoffMax < backoffMin {
		return nil, fmt.Errorf("realtime: reconnect_backoff_max must be >= reconnect_backoff_min: %w", errInvalidConfig)
	}
	bufferSize := cfg.BufferSize
	if bufferSize < 0 {
		return nil, fmt.Errorf("realtime: buffer size must not be negative: %w", errInvalidConfig)
	}
	if bufferSize == 0 {
		bufferSize = DefaultDispatchBuffer
	}

	wsURL := cfg.WSURL
	if wsURL == "" {
		derived, err := DeriveWSURL(cfg.SupabaseURL, cfg.APIKey)
		if err != nil {
			return nil, err
		}
		wsURL = derived
	} else if !strings.HasPrefix(wsURL, "ws://") && !strings.HasPrefix(wsURL, "wss://") {
		return nil, fmt.Errorf("realtime: websocket url must use ws or wss: %w", errInvalidConfig)
	}

	randFloat := cfg.RandFloat
	if randFloat == nil {
		randFloat = rand.Float64
	}
	now := cfg.Now
	if now == nil {
		now = time.Now
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}

	return &Client{
		wsURL:              wsURL,
		topicSuffix:        topicSuffix,
		workspaceID:        cfg.WorkspaceID,
		accessToken:        cfg.AccessToken,
		subscriptions:      subscriptions,
		tables:             seen,
		heartbeat:          heartbeat,
		backoffMin:         backoffMin,
		backoffMax:         backoffMax,
		randFloat:          randFloat,
		now:                now,
		logger:             logger,
		onError:            cfg.OnError,
		onOverflow:         cfg.OnOverflow,
		events:             make(chan ChangeEvent, bufferSize),
		reconcile:          make(chan struct{}, 1),
		state:              StateDown,
		since:              now(),
		pendingHeartbeats:  map[string]time.Time{},
		subscriptionTables: map[int64]string{},
	}, nil
}

var errInvalidConfig = errors.New("invalid config")

// Events returns the bounded dispatch channel. It is never closed by the
// client; consumers drain it while Run is active.
func (c *Client) Events() <-chan ChangeEvent { return c.events }

// ReconcileRequired signals (non-blocking, coalesced) that dispatch
// overflow dropped events and a reconciliation pass is needed.
func (c *Client) ReconcileRequired() <-chan struct{} { return c.reconcile }

// Status returns the current connection snapshot.
func (c *Client) Status() Status {
	c.mu.Lock()
	defer c.mu.Unlock()
	return Status{
		State:               c.state,
		Since:               c.since,
		ConnectedAt:         c.connectedAt,
		JoinedAt:            c.joinedAt,
		LastHeartbeatSentAt: c.lastHeartbeatSent,
		LastHeartbeatAckAt:  c.lastHeartbeatAck,
		LastEventAt:         c.lastEventAt,
		LastError:           c.lastError,
		LastErrorAt:         c.lastErrorAt,
		Stats:               c.stats,
	}
}

// ComponentStatus returns the state string for a health components map.
func (c *Client) ComponentStatus() string { return c.Status().State }

// Subscriptions returns a copy of the configured postgres_changes entries.
func (c *Client) Subscriptions() []PostgresChangeConfig {
	return append([]PostgresChangeConfig(nil), c.subscriptions...)
}

// SubscriptionTable maps a server-assigned subscription id to its table.
func (c *Client) SubscriptionTable(id int64) (string, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	table, ok := c.subscriptionTables[id]
	return table, ok
}

func (c *Client) nextRef() string {
	return fmt.Sprintf("%d", c.refCtr.Add(1))
}

func (c *Client) setStateLocked(state string) {
	if c.state != state {
		c.state = state
		c.since = c.now()
	}
}

func (c *Client) recordErrorLocked(err error) {
	c.lastError = err.Error()
	c.lastErrorAt = c.now()
}

func (c *Client) bump(fn func(*Stats)) {
	c.mu.Lock()
	fn(&c.stats)
	c.mu.Unlock()
}

// recomputeStateLocked derives healthy/degraded from join + heartbeat ack
// freshness. Healthy requires a completed join and no overdue heartbeat.
func (c *Client) recomputeStateLocked() {
	if c.connectedAt.IsZero() {
		c.setStateLocked(StateDown)
		return
	}
	if !c.joined {
		c.setStateLocked(StateDegraded)
		return
	}
	if c.systemError {
		// A channel system error is cleared only by a successful
		// (re)join: heartbeat acks alone do not prove the channel
		// healthy again.
		c.setStateLocked(StateDegraded)
		return
	}
	now := c.now()
	for _, sentAt := range c.pendingHeartbeats {
		if now.Sub(sentAt) > c.heartbeat {
			c.setStateLocked(StateDegraded)
			return
		}
	}
	c.setStateLocked(StateHealthy)
}

func (c *Client) fail(err error) {
	c.mu.Lock()
	c.recordErrorLocked(err)
	c.connectedAt = time.Time{}
	c.joined = false
	c.systemError = false
	c.pendingHeartbeats = map[string]time.Time{}
	c.subscriptionTables = map[int64]string{}
	c.setStateLocked(StateDown)
	c.mu.Unlock()
	if c.onError != nil {
		c.onError(err)
	}
}

// backoffTracker sequences reconnect delays. The attempt counter resets
// when a session reached a successful join (join reply ok received), so
// the first retry after a healthy session starts at the base delay again;
// consecutive failures keep growing exponentially (with jitter).
type backoffTracker struct {
	attempt int
}

func (b *backoffTracker) next(joined bool, base, max time.Duration, randFloat func() float64) time.Duration {
	if joined {
		b.attempt = 0
	}
	delay := BackoffDelay(b.attempt, base, max, randFloat)
	b.attempt++
	return delay
}

// lastReaderDone returns the completion channel of the current (or most
// recent) session's reader goroutine, closed when that goroutine exits.
func (c *Client) lastReaderDone() <-chan struct{} {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.readerDone
}

// Run loops dial -> join -> heartbeat -> dispatch until ctx is cancelled,
// reconnecting with exponential backoff + jitter after drops. It returns
// nil on cancellation.
func (c *Client) Run(ctx context.Context) error {
	tracker := backoffTracker{}
	for {
		if ctx.Err() != nil {
			return nil
		}
		c.sessionJoined.Store(false)
		err := c.runOnce(ctx)
		if ctx.Err() != nil {
			return nil
		}
		if err != nil {
			c.fail(err)
			c.logger.Warn("realtime session ended; will reconnect",
				"error", err.Error(), "url", RedactedURL(c.wsURL))
		}
		delay := tracker.next(c.sessionJoined.Load(), c.backoffMin, c.backoffMax, c.randFloat)
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil
		case <-timer.C:
		}
	}
}

func (c *Client) runOnce(ctx context.Context) error {
	conn, err := dialWS(c.wsURL)
	if err != nil {
		return fmt.Errorf("realtime dial: %w", err)
	}
	defer func() { _ = conn.Close() }()

	c.mu.Lock()
	c.connectedAt = c.now()
	c.joined = false
	c.systemError = false
	c.pendingHeartbeats = map[string]time.Time{}
	c.subscriptionTables = map[int64]string{}
	c.stats.Dials++
	if c.stats.Dials > 1 {
		c.stats.Reconnects++
	}
	c.setStateLocked(StateDegraded)
	c.mu.Unlock()
	c.logger.Info("realtime connected", "url", RedactedURL(c.wsURL))

	joinRef := c.nextRef()
	join, err := BuildJoinMessage(c.topicSuffix, c.subscriptions, c.accessToken, joinRef, joinRef)
	if err != nil {
		return fmt.Errorf("realtime build join: %w", err)
	}
	rawJoin, err := json.Marshal(join)
	if err != nil {
		return fmt.Errorf("realtime marshal join: %w", err)
	}
	if err := conn.SendText(string(rawJoin)); err != nil {
		return fmt.Errorf("realtime send join: %w", err)
	}
	c.logger.Info("realtime join sent", "topic", join.Topic, "ref", joinRef,
		"tables", len(c.subscriptions))

	type readResult struct {
		payload []byte
		err     error
	}
	reads := make(chan readResult, 16)
	sessionDone := make(chan struct{})
	readerDone := make(chan struct{})
	c.mu.Lock()
	c.readerDone = readerDone
	c.mu.Unlock()
	defer close(sessionDone)
	go func() {
		defer close(readerDone)
		for {
			_, payload, rerr := conn.ReadMessage()
			select {
			case reads <- readResult{payload: payload, err: rerr}:
			case <-sessionDone:
				return
			}
			if rerr != nil {
				return
			}
		}
	}()

	heartbeatTimer := time.NewTimer(c.heartbeat)
	defer heartbeatTimer.Stop()
	for {
		select {
		case <-ctx.Done():
			leave := LeaveMessage(join.Topic, c.nextRef(), joinRef)
			if raw, err := json.Marshal(leave); err == nil {
				_ = conn.SendText(string(raw))
			}
			c.mu.Lock()
			c.connectedAt = time.Time{}
			c.joined = false
			c.setStateLocked(StateDown)
			c.mu.Unlock()
			return nil
		case <-heartbeatTimer.C:
			ref := c.nextRef()
			raw, err := json.Marshal(HeartbeatMessage(ref))
			if err != nil {
				return fmt.Errorf("realtime marshal heartbeat: %w", err)
			}
			if err := conn.SendText(string(raw)); err != nil {
				return fmt.Errorf("realtime send heartbeat: %w", err)
			}
			c.mu.Lock()
			c.pendingHeartbeats[ref] = c.now()
			c.lastHeartbeatSent = c.now()
			c.stats.HeartbeatSent++
			c.recomputeStateLocked()
			c.mu.Unlock()
			heartbeatTimer.Reset(c.heartbeat)
		case res := <-reads:
			if res.err != nil {
				return fmt.Errorf("realtime read: %w", res.err)
			}
			if err := c.handleMessage(res.payload); err != nil {
				return err
			}
		}
	}
}

func (c *Client) handleMessage(payload []byte) error {
	var msg Message
	if err := json.Unmarshal(payload, &msg); err != nil {
		c.bump(func(s *Stats) { s.ParseErrors++ })
		err = fmt.Errorf("realtime parse message: %w", err)
		c.reportError(err)
		return nil
	}
	switch msg.Event {
	case "phx_reply":
		if msg.Topic == "phoenix" {
			c.handleHeartbeatAck(msg)
			return nil
		}
		return c.handleJoinReply(msg)
	case "postgres_changes":
		c.handleChange(msg)
		return nil
	case "system":
		c.handleSystem(msg)
		return nil
	default:
		c.logger.Debug("realtime message ignored", "topic", msg.Topic, "event", msg.Event, "ref", msg.Ref)
		return nil
	}
}

func (c *Client) handleHeartbeatAck(msg Message) {
	reply, perr := ParseReply(msg.Payload)
	c.mu.Lock()
	if _, pending := c.pendingHeartbeats[msg.Ref]; pending {
		delete(c.pendingHeartbeats, msg.Ref)
	}
	c.stats.HeartbeatAcks++
	c.lastHeartbeatAck = c.now()
	if perr != nil {
		c.recordErrorLocked(perr)
	}
	c.recomputeStateLocked()
	c.mu.Unlock()
	if perr != nil {
		c.reportError(perr)
		c.logger.Warn("realtime heartbeat ack not ok", "ref", msg.Ref, "status", reply.Status)
	}
}

func (c *Client) handleJoinReply(msg Message) error {
	reply, err := ParseReply(msg.Payload)
	if err != nil {
		c.bump(func(s *Stats) { s.SystemErrors++ })
		c.reportError(err)
		return fmt.Errorf("realtime join: %w", err)
	}
	c.mu.Lock()
	c.subscriptionTables = map[int64]string{}
	for _, sub := range reply.Subscriptions {
		c.subscriptionTables[sub.ID] = sub.Table
	}
	c.joined = true
	c.systemError = false
	c.sessionJoined.Store(true)
	c.joinedAt = c.now()
	c.stats.Joins++
	c.recomputeStateLocked()
	c.mu.Unlock()
	c.logger.Info("realtime joined", "topic", msg.Topic, "ref", msg.Ref,
		"subscriptions", len(reply.Subscriptions))
	return nil
}

func (c *Client) handleSystem(msg Message) {
	parsed, err := ParseSystemMessage(msg.Payload)
	if err != nil {
		c.bump(func(s *Stats) { s.SystemErrors++ })
		c.mu.Lock()
		c.recordErrorLocked(err)
		c.systemError = true
		c.recomputeStateLocked()
		c.mu.Unlock()
		c.reportError(err)
		c.logger.Warn("realtime system error", "topic", msg.Topic,
			"status", parsed.Status, "message", parsed.Message, "channel", parsed.Channel)
		return
	}
	c.logger.Info("realtime system", "topic", msg.Topic, "status", parsed.Status,
		"message", parsed.Message, "extension", parsed.Extension, "channel", parsed.Channel)
}

func (c *Client) handleChange(msg Message) {
	ev, err := ParseChangeEvent(msg.Payload)
	if err != nil {
		var changeErrs *ChangeErrorsError
		if errors.As(err, &changeErrs) {
			c.bump(func(s *Stats) { s.ChangeErrors++ })
		} else {
			c.bump(func(s *Stats) { s.ParseErrors++ })
		}
		c.mu.Lock()
		c.recordErrorLocked(err)
		c.mu.Unlock()
		c.reportError(err)
		c.logger.Warn("realtime change not dispatchable", "error", err.Error(),
			"table", ev.Table, "type", ev.Type)
		return
	}

	if !c.passesSecondLayer(ev) {
		c.bump(func(s *Stats) { s.FilteredOut++ })
		c.logger.Debug("realtime event filtered out (second layer)",
			"type", ev.Type, "table", ev.Table, "record_id", ev.RecordID)
		return
	}

	select {
	case c.events <- ev:
		c.mu.Lock()
		c.stats.Dispatched++
		c.lastEventAt = c.now()
		c.mu.Unlock()
		c.logger.Info("realtime event dispatched", "type", ev.Type, "schema", ev.Schema,
			"table", ev.Table, "record_id", ev.RecordID, "workspace_id", ev.WorkspaceID)
	default:
		c.bump(func(s *Stats) { s.Overflow++ })
		select {
		case c.reconcile <- struct{}{}:
		default:
		}
		c.logger.Warn("realtime dispatch overflow; reconciliation required",
			"type", ev.Type, "table", ev.Table, "record_id", ev.RecordID)
		if c.onOverflow != nil {
			c.onOverflow()
		}
	}
}

// passesSecondLayer is the client-side workspace/table check behind the
// server-side filter. A present workspace_id must match; an absent one is
// only tolerated for DELETE, whose record may carry just the old key.
func (c *Client) passesSecondLayer(ev ChangeEvent) bool {
	if ev.Table != "" && !c.tables[ev.Table] {
		return false
	}
	if len(ev.SubscriptionIDs) > 0 {
		c.mu.Lock()
		mapped := map[int64]string{}
		for id, table := range c.subscriptionTables {
			mapped[id] = table
		}
		c.mu.Unlock()
		if len(mapped) > 0 {
			known := false
			for _, id := range ev.SubscriptionIDs {
				if table, ok := mapped[id]; ok && table == ev.Table {
					known = true
					break
				}
			}
			if !known {
				return false
			}
		}
	}
	if ev.HasWorkspaceID {
		return ev.WorkspaceID == c.workspaceID && ev.WorkspaceID != ""
	}
	return ev.Type == EventDelete
}

func (c *Client) reportError(err error) {
	c.mu.Lock()
	c.recordErrorLocked(err)
	c.mu.Unlock()
	if c.onError != nil {
		c.onError(err)
	}
}

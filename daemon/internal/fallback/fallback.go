// Package fallback is the sparse PostgREST reconciliation poller: the
// safety net for rows the Realtime subscriber missed while it was
// degraded or down.
//
// Each pass pages every daemon-consumed table by its (updated_at, id)
// cursor and feeds the rows through the same delivery queue and
// question-waiter wake path the Realtime subscriber uses, deriving
// identities with the delivery package's own helpers. A row already
// delivered by Realtime therefore collapses into the existing queue
// item instead of delivering twice, and an answered question wakes its
// waiters exactly as a Realtime change would — waiters still resolve
// only from a fresh row read, never from poll data.
//
// Cadence is state-driven: while Realtime is healthy the poller idles
// at the sparse interval (15–30s by contract, 20s default); when
// Realtime reports degraded or down it switches to the shorter active
// interval, and it returns to sparse once Realtime recovers. Failed
// passes back off exponentially with jitter up to a cap. The PostgREST
// client owns per-request transient retries; this package owns only
// the spacing between passes, so the two layers never storm together.
//
// A table's cursor advances only after its whole batch was processed
// and the new position persisted, so an error mid-batch leaves the
// cursor unchanged and the retry refetches the batch (already-enqueued
// rows collapse by identity). Persistence is atomic (temp file, sync,
// rename) in the workspace state directory; on restart the poller
// resumes from the persisted positions. The one loss window is a crash
// between enqueue and persist, bounded by a single batch per table:
// those rows replay after restart and are collapsed by the queue only
// if their DB state already excludes them (the inbox status filter) —
// process-local dedup does not survive a restart, which is why the
// persisted cursor, not dedup retention, carries restart resume.
package fallback

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"strconv"
	"strings"
	"sync"
	"time"

	"togethercode/daemon/internal/clock"
	"togethercode/daemon/internal/delivery"
	"togethercode/daemon/internal/postgrest"
	"togethercode/daemon/internal/realtime"
)

// Modes reported in stats and health.
const (
	ModeSparse = "sparse"
	ModeActive = "active"
)

// Cadence bounds. The sparse interval is contractually 15–30s; the
// active interval is the degraded/down cadence and must stay well
// clear of a tight loop.
const (
	DefaultSparseInterval = 20 * time.Second
	MinSparseInterval     = 15 * time.Second
	MaxSparseInterval     = 30 * time.Second
	DefaultActiveInterval = 5 * time.Second
	MinActiveInterval     = time.Second
	DefaultBackoffMax     = 5 * time.Minute
	DefaultBatchLimit     = 100
)

// DefaultTables is the minimal daemon-consumed set reconciled by the
// poll, derived from the Realtime subscriptions: inbox (delivery),
// questions (blocking-wait wake-ups), events (queue identities), and
// agents/tasks (queue items the extension consumes). Plans and task
// dependencies are read on demand through the proxy, never pushed
// through the queue, so the sparse poll does not spend quota on them.
var DefaultTables = []string{"inbox", "questions", "events", "agents", "tasks"}

var errInvalid = errors.New("invalid value")

// Fetcher is the changed-rows read surface the poller needs. The
// PostgREST client satisfies it.
type Fetcher interface {
	ListChanged(ctx context.Context, table, workspaceID string, after Cursor, hasCursor bool, limit int) ([]map[string]any, error)
}

// QuestionNotifier wakes blocking question waiters. The proxy service
// satisfies it; a notification is only a hint and waiters re-read.
type QuestionNotifier interface {
	NotifyQuestionChange(ev realtime.ChangeEvent)
}

// Config configures a Poller. Fetcher, Queue, and WorkspaceID are
// required. Zero durations take the documented defaults; a set sparse
// interval must lie within [MinSparseInterval, MaxSparseInterval].
type Config struct {
	Fetcher     Fetcher
	Queue       *delivery.Queue
	WorkspaceID string
	// CursorPath is the persisted cursor file. Empty disables
	// persistence (cursors live in memory only).
	CursorPath     string
	SparseInterval time.Duration
	ActiveInterval time.Duration
	BackoffMax     time.Duration
	BatchLimit     int
	Tables         []string
	Clock          clock.Clock
	// StateFunc reports the Realtime connection state ("healthy",
	// "degraded", "down"); nil means healthy. Degraded and down select
	// the active cadence, anything else the sparse cadence.
	StateFunc func() string
	// Reconcile, when set, triggers an immediate pass on each signal
	// (the Realtime overflow channel). Signals coalesce.
	Reconcile <-chan struct{}
	Notifier  QuestionNotifier
	Logger    *slog.Logger
	RandFloat func() float64
}

// Stats is a point-in-time snapshot of poller counters and position.
type Stats struct {
	Mode          string
	State         string
	Passes        int
	RowsFetched   int
	RowsEnqueued  int // rows inserted as new queue items
	RowsDeduped   int // rows collapsed into existing queue items
	RowsSkipped   int // rows not offered to the queue (status/workspace filter)
	Failures      int // consecutive failed passes
	TotalFailures int
	LastSuccessAt time.Time
	LastError     string
	LastDelay     time.Duration // delay computed after the latest pass
	Cursors       map[string]Cursor
	HasCursor     map[string]bool
}

// Poller reconciles missed rows into the shared queue/waiter paths.
type Poller struct {
	fetcher        Fetcher
	queue          *delivery.Queue
	workspaceID    string
	cursorPath     string
	sparseInterval time.Duration
	activeInterval time.Duration
	backoffMax     time.Duration
	batchLimit     int
	tables         []string
	clk            clock.Clock
	stateFunc      func() string
	reconcile      <-chan struct{}
	notifier       QuestionNotifier
	logger         *slog.Logger
	randFloat      func() float64

	trigger chan struct{}

	mu            sync.Mutex
	cursors       map[string]Cursor
	hasCursor     map[string]bool
	passes        int
	rowsFetched   int
	rowsEnqueued  int
	rowsDeduped   int
	rowsSkipped   int
	failures      int
	totalFailures int
	lastSuccessAt time.Time
	lastError     string
	lastDelay     time.Duration
	mode          string
}

// New validates cfg, loads any persisted cursors, and returns a
// Poller. No network I/O happens here.
func New(cfg Config) (*Poller, error) {
	if cfg.Fetcher == nil {
		return nil, fmt.Errorf("fallback: fetcher is required: %w", errInvalid)
	}
	if cfg.Queue == nil {
		return nil, fmt.Errorf("fallback: queue is required: %w", errInvalid)
	}
	ws := strings.TrimSpace(cfg.WorkspaceID)
	if ws == "" {
		return nil, fmt.Errorf("fallback: workspace_id is required: %w", errInvalid)
	}
	sparse := cfg.SparseInterval
	if sparse == 0 {
		sparse = DefaultSparseInterval
	}
	if sparse < MinSparseInterval || sparse > MaxSparseInterval {
		return nil, fmt.Errorf("fallback: sparse_interval %s outside [%s, %s]: %w", sparse, MinSparseInterval, MaxSparseInterval, errInvalid)
	}
	active := cfg.ActiveInterval
	if active == 0 {
		active = DefaultActiveInterval
	}
	if active < MinActiveInterval {
		return nil, fmt.Errorf("fallback: active_interval %s below minimum %s: %w", active, MinActiveInterval, errInvalid)
	}
	if active >= sparse {
		return nil, fmt.Errorf("fallback: active_interval %s must be below sparse_interval %s: %w", active, sparse, errInvalid)
	}
	backoffMax := cfg.BackoffMax
	if backoffMax == 0 {
		backoffMax = DefaultBackoffMax
	}
	if backoffMax < active {
		return nil, fmt.Errorf("fallback: backoff_max %s below active_interval %s: %w", backoffMax, active, errInvalid)
	}
	limit := cfg.BatchLimit
	if limit == 0 {
		limit = DefaultBatchLimit
	}
	if limit < 0 || limit > 500 {
		return nil, fmt.Errorf("fallback: batch_limit %d outside [1, 500]: %w", limit, errInvalid)
	}
	tables := cfg.Tables
	if len(tables) == 0 {
		tables = append([]string(nil), DefaultTables...)
	}
	for _, table := range tables {
		if strings.TrimSpace(table) == "" {
			return nil, fmt.Errorf("fallback: table name is empty: %w", errInvalid)
		}
	}
	clk := cfg.Clock
	if clk == nil {
		clk = clock.NewReal()
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	randFloat := cfg.RandFloat
	if randFloat == nil {
		randFloat = rand.Float64
	}
	p := &Poller{
		fetcher:        cfg.Fetcher,
		queue:          cfg.Queue,
		workspaceID:    ws,
		cursorPath:     strings.TrimSpace(cfg.CursorPath),
		sparseInterval: sparse,
		activeInterval: active,
		backoffMax:     backoffMax,
		batchLimit:     limit,
		tables:         append([]string(nil), tables...),
		clk:            clk,
		stateFunc:      cfg.StateFunc,
		reconcile:      cfg.Reconcile,
		notifier:       cfg.Notifier,
		logger:         logger,
		randFloat:      randFloat,
		trigger:        make(chan struct{}, 1),
		cursors:        map[string]Cursor{},
		hasCursor:      map[string]bool{},
		mode:           ModeSparse,
	}
	if p.cursorPath != "" {
		loaded, err := loadCursors(p.cursorPath, ws)
		if err != nil {
			return nil, err
		}
		for table, cur := range loaded {
			p.cursors[table] = cur
			p.hasCursor[table] = true
		}
	}
	return p, nil
}

// Trigger requests an immediate reconciliation pass. It never blocks
// and coalesces with any pending trigger or reconcile signal.
func (p *Poller) Trigger() {
	select {
	case p.trigger <- struct{}{}:
	default:
	}
}

// ModeFor maps a Realtime connection state to a poll mode.
func ModeFor(state string) string {
	if state == realtime.StateDegraded || state == realtime.StateDown {
		return ModeActive
	}
	return ModeSparse
}

// Run polls immediately, then once per computed delay, until ctx is
// cancelled. A reconcile signal or Trigger short-circuits the wait
// into an immediate pass. Failed passes are logged and counted; they
// never stop the schedule. Run returns ctx.Err().
func (p *Poller) Run(ctx context.Context) error {
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		p.PollOnce(ctx)
		delay := p.nextDelay()
		if err := ctx.Err(); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-p.clk.After(delay):
		case <-p.reconcile:
		case <-p.trigger:
		}
	}
}

// nextDelay computes the wait after the latest pass: exponential
// backoff with equal jitter while passes keep failing, otherwise the
// state-driven cadence. The formula reuses the PostgREST client's
// BackoffDelay with poll-scale bounds; only the spacing between passes
// lives here.
func (p *Poller) nextDelay() time.Duration {
	p.mu.Lock()
	defer p.mu.Unlock()
	var delay time.Duration
	if p.failures > 0 {
		delay = postgrest.BackoffDelay(p.failures-1, p.activeInterval, p.backoffMax, p.randFloat)
	} else if p.mode == ModeActive {
		delay = p.activeInterval
	} else {
		delay = p.sparseInterval
	}
	p.lastDelay = delay
	return delay
}

// PollOnce runs one reconciliation pass over every table in order,
// single-flight by construction (passes are sequential). It returns
// the first error encountered; tables after the failing one wait for
// the next pass, and the failing table's cursor is unchanged.
func (p *Poller) PollOnce(ctx context.Context) error {
	state := ""
	if p.stateFunc != nil {
		state = p.stateFunc()
	}
	p.mu.Lock()
	p.passes++
	p.mode = ModeFor(state)
	p.mu.Unlock()

	for _, table := range p.tables {
		if err := p.pollTable(ctx, table); err != nil {
			p.mu.Lock()
			p.failures++
			p.totalFailures++
			p.lastError = err.Error()
			p.mu.Unlock()
			p.logger.Warn("fallback pass failed", "table", table, "error", err.Error())
			return err
		}
	}
	p.mu.Lock()
	p.failures = 0
	p.lastSuccessAt = p.clk.Now()
	p.mu.Unlock()
	return nil
}

func (p *Poller) pollTable(ctx context.Context, table string) error {
	p.mu.Lock()
	after := p.cursors[table]
	has := p.hasCursor[table]
	p.mu.Unlock()

	rows, err := p.fetcher.ListChanged(ctx, table, p.workspaceID, after, has, p.batchLimit)
	if err != nil {
		return fmt.Errorf("fallback: fetch %s: %w", table, err)
	}
	if len(rows) == 0 {
		return nil
	}
	p.mu.Lock()
	p.rowsFetched += len(rows)
	p.mu.Unlock()

	var last Cursor
	for _, row := range rows {
		cur, err := rowCursor(row)
		if err != nil {
			return fmt.Errorf("fallback: %s row cursor: %w", table, err)
		}
		last = cur
		enqueued, inserted, skipped, err := p.processRow(table, row)
		if err != nil {
			return fmt.Errorf("fallback: process %s row: %w", table, err)
		}
		p.mu.Lock()
		switch {
		case skipped:
			p.rowsSkipped++
		case inserted:
			p.rowsEnqueued++
		case enqueued:
			p.rowsDeduped++
		}
		p.mu.Unlock()
	}

	// Advance only now: every row processed (or correctly skipped) and
	// the new position persisted. A persist failure leaves the
	// in-memory cursor at the old position so the retry refetches and
	// the queue collapses any re-enqueue by identity.
	if p.cursorPath != "" {
		p.mu.Lock()
		next := make(map[string]Cursor, len(p.cursors)+1)
		for t, c := range p.cursors {
			next[t] = c
		}
		next[table] = last
		p.mu.Unlock()
		if err := saveCursors(p.cursorPath, p.workspaceID, next); err != nil {
			return err
		}
	}
	p.mu.Lock()
	p.cursors[table] = last
	p.hasCursor[table] = true
	p.mu.Unlock()
	return nil
}

// processRow feeds one fetched row into the shared queue/waiter paths.
// It reports whether the row was offered to the queue, whether it was
// inserted as a new item, and whether it was deliberately skipped.
func (p *Poller) processRow(table string, row map[string]any) (offered, inserted, skipped bool, err error) {
	if ws := rowString(row, "workspace_id"); ws != "" && ws != p.workspaceID {
		p.logger.Warn("fallback row for another workspace skipped", "table", table)
		return false, false, true, nil
	}
	switch table {
	case "inbox":
		// Only pending rows are undelivered external messages. A
		// delivered or acked row was already handed out; offering it
		// again after a restart (when dedup is empty) would
		// redeliver it, so the poll leaves it to the cursor.
		if status := rowString(row, "status"); status != "pending" {
			return false, false, true, nil
		}
		in := delivery.InboxInput(row)
		in.Kind = "inbox:" + changeType(row)
		_, ins, err := p.queue.Enqueue(in)
		return true, ins, false, err
	case "questions":
		ev := synthChange(table, row)
		in, err := delivery.MessageFromChange(ev)
		if err != nil {
			return false, false, false, err
		}
		in.Source = delivery.SourceFallback
		_, ins, err := p.queue.Enqueue(in)
		if err != nil {
			return true, false, false, err
		}
		if p.notifier != nil {
			p.notifier.NotifyQuestionChange(ev)
		}
		return true, ins, false, nil
	default:
		ev := synthChange(table, row)
		in, err := delivery.MessageFromChange(ev)
		if err != nil {
			return false, false, false, err
		}
		in.Source = delivery.SourceFallback
		_, ins, err := p.queue.Enqueue(in)
		return true, ins, false, err
	}
}

// synthChange builds the ChangeEvent the Realtime path would have
// carried for this row version: INSERT when the row was never updated
// after creation, UPDATE otherwise, with the row's updated_at as the
// version stamp. Derivation helpers then produce the identical queue
// identity whichever path sees the row first.
func synthChange(table string, row map[string]any) realtime.ChangeEvent {
	ev := realtime.ChangeEvent{
		Type:            changeTypeUpper(row),
		Table:           table,
		Record:          row,
		RecordID:        renderIDValue(row["id"]),
		WorkspaceID:     rowString(row, "workspace_id"),
		HasWorkspaceID:  row["workspace_id"] != nil,
		CommitTimestamp: parseRowTime(row, "updated_at"),
	}
	return ev
}

func changeType(row map[string]any) string {
	return strings.ToLower(changeTypeUpper(row))
}

func changeTypeUpper(row map[string]any) string {
	created := parseRowTime(row, "created_at")
	updated := parseRowTime(row, "updated_at")
	if !created.IsZero() && !updated.IsZero() && created.Equal(updated) {
		return realtime.EventInsert
	}
	return realtime.EventUpdate
}

// Stats returns the current counters snapshot.
func (p *Poller) Stats() Stats {
	p.mu.Lock()
	defer p.mu.Unlock()
	s := Stats{
		Mode:          p.mode,
		Passes:        p.passes,
		RowsFetched:   p.rowsFetched,
		RowsEnqueued:  p.rowsEnqueued,
		RowsDeduped:   p.rowsDeduped,
		RowsSkipped:   p.rowsSkipped,
		Failures:      p.failures,
		TotalFailures: p.totalFailures,
		LastSuccessAt: p.lastSuccessAt,
		LastError:     p.lastError,
		LastDelay:     p.lastDelay,
		Cursors:       make(map[string]Cursor, len(p.cursors)),
		HasCursor:     make(map[string]bool, len(p.hasCursor)),
	}
	if p.stateFunc != nil {
		s.State = p.stateFunc()
	}
	for t, c := range p.cursors {
		s.Cursors[t] = c
	}
	for t, h := range p.hasCursor {
		s.HasCursor[t] = h
	}
	return s
}

// Cursor returns one table's persisted position.
func (p *Poller) Cursor(table string) (Cursor, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	cur, ok := p.cursors[table]
	return cur, ok && p.hasCursor[table]
}

// HealthComponents returns status strings for the health endpoint:
// mode, last success, consecutive failures, and per-table cursor
// positions. Values carry no message content or credentials.
func (p *Poller) HealthComponents() map[string]string {
	s := p.Stats()
	lastSuccess := "never"
	if !s.LastSuccessAt.IsZero() {
		lastSuccess = s.LastSuccessAt.UTC().Format(time.RFC3339)
	}
	summary := fmt.Sprintf("mode=%s state=%s last_success=%s failures=%d last_delay=%s fetched=%d enqueued=%d deduped=%d skipped=%d",
		s.Mode, emptyAs(s.State, "healthy"), lastSuccess, s.Failures,
		s.LastDelay.String(), s.RowsFetched, s.RowsEnqueued, s.RowsDeduped, s.RowsSkipped)
	var curs strings.Builder
	for _, table := range p.tables {
		cur, ok := s.Cursors[table]
		if !ok || !s.HasCursor[table] {
			continue
		}
		if curs.Len() > 0 {
			curs.WriteString(",")
		}
		fmt.Fprintf(&curs, "%s:%s#%d", table, cur.UpdatedAt.UTC().Format(time.RFC3339Nano), cur.ID)
	}
	out := map[string]string{"fallback": summary}
	if curs.Len() > 0 {
		out["fallback_cursors"] = curs.String()
	}
	return out
}

func rowCursor(row map[string]any) (Cursor, error) {
	updated := parseRowTime(row, "updated_at")
	if updated.IsZero() {
		return Cursor{}, errors.New("row has no usable updated_at")
	}
	id, err := rowID(row)
	if err != nil {
		return Cursor{}, err
	}
	return Cursor{UpdatedAt: updated, ID: id}, nil
}

func rowID(row map[string]any) (int64, error) {
	switch v := row["id"].(type) {
	case json.Number:
		return v.Int64()
	case float64:
		if v == float64(int64(v)) {
			return int64(v), nil
		}
	case int64:
		return v, nil
	case int:
		return int64(v), nil
	case string:
		return strconv.ParseInt(strings.TrimSpace(v), 10, 64)
	}
	return 0, fmt.Errorf("row id %v is not an integer", row["id"])
}

func rowString(row map[string]any, key string) string {
	if s, ok := row[key].(string); ok {
		return strings.TrimSpace(s)
	}
	if n, ok := row[key].(json.Number); ok {
		return n.String()
	}
	return ""
}

func renderIDValue(v any) string {
	switch t := v.(type) {
	case json.Number:
		return t.String()
	case float64:
		if t == float64(int64(t)) {
			return strconv.FormatInt(int64(t), 10)
		}
	case int64:
		return strconv.FormatInt(t, 10)
	case int:
		return strconv.Itoa(t)
	case string:
		return strings.TrimSpace(t)
	}
	return ""
}

func parseRowTime(row map[string]any, key string) time.Time {
	s := rowString(row, key)
	if s == "" {
		return time.Time{}
	}
	t, err := parseTime(s)
	if err != nil {
		return time.Time{}
	}
	return t
}

func parseTime(s string) (time.Time, error) {
	return time.Parse(time.RFC3339Nano, strings.TrimSpace(s))
}

func emptyAs(s, fallback string) string {
	if strings.TrimSpace(s) == "" {
		return fallback
	}
	return s
}

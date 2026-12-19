// Package heartbeat writes daemon liveness to Supabase on a schedule:
// the workspace registry row (so the phone can select workspaces by
// display name) and, when an agent registration is configured, the
// agent row with status online and the last-heartbeat timestamp.
//
// Failure handling is deliberately forgiving: a failed beat is surfaced
// as an error and counted, never a panic, and the schedule continues
// (per-request retry with backoff lives in the PostgREST client). After
// MissedThreshold consecutive failed beats the local agent status
// becomes stale and one best-effort stale write is attempted. An
// explicit Shutdown writes attention_needed. Silence is never turned
// into a task state: this package writes only workspace and agent
// liveness rows, and no code path here marks work done.
package heartbeat

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"togethercode/daemon/internal/clock"
	"togethercode/daemon/internal/postgrest"
)

// Defaults applied when Config leaves a value zero. The interval
// mirrors the daemon configuration heartbeat default; the recording of
// effective values is exposed through Stats and Status.
const (
	DefaultInterval        = 15 * time.Second
	DefaultMissedThreshold = 3
)

var errInvalid = errors.New("invalid value")

// Writer is the liveness-write surface the scheduler needs. The
// PostgREST client satisfies it.
type Writer interface {
	UpsertWorkspace(ctx context.Context, ws postgrest.WorkspaceUpsert) error
	UpsertAgent(ctx context.Context, ag postgrest.AgentUpsert) error
}

// Config configures a Scheduler.
type Config struct {
	Writer          Writer
	WorkspaceID     string
	DisplayName     string
	Agent           *postgrest.AgentUpsert // optional; workspace_id/agent_id/role come from here
	Interval        time.Duration          // default DefaultInterval
	MissedThreshold int                    // consecutive failed beats before stale; default DefaultMissedThreshold
	Clock           clock.Clock
	Logger          *slog.Logger
}

// Stats is a point-in-time snapshot of scheduler counters.
type Stats struct {
	Beats               int
	Failures            int
	ConsecutiveFailures int
	LastSuccessAt       time.Time
	LastFailureAt       time.Time
	LastError           string
	AgentStatus         string // configured agent's locally tracked status; "" without an agent
	Interval            time.Duration
	MissedThreshold     int
}

// Scheduler periodically writes liveness rows.
type Scheduler struct {
	writer          Writer
	workspaceID     string
	displayName     string
	agent           *postgrest.AgentUpsert
	interval        time.Duration
	missedThreshold int
	clk             clock.Clock
	logger          *slog.Logger

	mu                  sync.Mutex
	beats               int
	failures            int
	consecutiveFailures int
	lastSuccessAt       time.Time
	lastFailureAt       time.Time
	lastError           string
	agentStatus         string
	shutdownWritten     bool
}

// New validates cfg and returns a Scheduler. No network I/O happens
// here; the first write happens on Beat or Run.
func New(cfg Config) (*Scheduler, error) {
	if cfg.Writer == nil {
		return nil, fmt.Errorf("heartbeat: writer is required: %w", errInvalid)
	}
	workspaceID := strings.TrimSpace(cfg.WorkspaceID)
	displayName := strings.TrimSpace(cfg.DisplayName)
	if workspaceID == "" {
		return nil, fmt.Errorf("heartbeat: workspace_id is required: %w", errInvalid)
	}
	if displayName == "" {
		return nil, fmt.Errorf("heartbeat: display_name is required: %w", errInvalid)
	}
	interval := cfg.Interval
	if interval == 0 {
		interval = DefaultInterval
	}
	if interval < 0 {
		return nil, fmt.Errorf("heartbeat: interval: %w", errInvalid)
	}
	threshold := cfg.MissedThreshold
	if threshold == 0 {
		threshold = DefaultMissedThreshold
	}
	if threshold < 1 {
		return nil, fmt.Errorf("heartbeat: missed_threshold must be >= 1: %w", errInvalid)
	}
	clk := cfg.Clock
	if clk == nil {
		clk = clock.NewReal()
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	var agent *postgrest.AgentUpsert
	agentStatus := ""
	if cfg.Agent != nil {
		cp := *cfg.Agent
		if strings.TrimSpace(cp.WorkspaceID) == "" {
			cp.WorkspaceID = workspaceID
		}
		agent = &cp
		agentStatus = postgrest.AgentStatusOnline
	}
	return &Scheduler{
		writer:          cfg.Writer,
		workspaceID:     workspaceID,
		displayName:     displayName,
		agent:           agent,
		interval:        interval,
		missedThreshold: threshold,
		clk:             clk,
		logger:          logger,
		agentStatus:     agentStatus,
	}, nil
}

// Beat performs one liveness cycle: workspace registry upsert first
// (agent rows reference it), then the agent heartbeat when configured.
// On failure the error is returned and counted; when consecutive
// failures reach the missed threshold the agent is locally marked
// stale and one best-effort stale agent write is attempted.
func (s *Scheduler) Beat(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return fmt.Errorf("heartbeat: %w", err)
	}
	now := s.clk.Now()
	if err := s.writer.UpsertWorkspace(ctx, postgrest.WorkspaceUpsert{
		ID:          s.workspaceID,
		DisplayName: s.displayName,
	}); err != nil {
		return s.recordFailure(ctx, now, fmt.Errorf("heartbeat: workspace upsert: %w", err))
	}
	if s.agent != nil {
		ag := *s.agent
		ag.Status = postgrest.AgentStatusOnline
		ag.LastHeartbeatAt = now
		if err := s.writer.UpsertAgent(ctx, ag); err != nil {
			return s.recordFailure(ctx, now, fmt.Errorf("heartbeat: agent upsert: %w", err))
		}
	}
	s.mu.Lock()
	s.beats++
	s.consecutiveFailures = 0
	s.lastSuccessAt = now
	if s.agent != nil {
		s.agentStatus = postgrest.AgentStatusOnline
	}
	s.mu.Unlock()
	s.logger.Info("heartbeat written", "workspace_id", s.workspaceID)
	return nil
}

func (s *Scheduler) recordFailure(ctx context.Context, now time.Time, err error) error {
	s.mu.Lock()
	s.failures++
	s.consecutiveFailures++
	s.lastFailureAt = now
	s.lastError = err.Error()
	stale := s.agent != nil && s.consecutiveFailures >= s.missedThreshold
	if stale {
		s.agentStatus = postgrest.AgentStatusStale
	}
	s.mu.Unlock()

	s.logger.Warn("heartbeat failed", "error", err.Error(),
		"consecutive_failures", s.Stats().ConsecutiveFailures)
	if stale {
		// Best-effort: the transport may already be the problem, so a
		// failure here is logged and folded into the returned error
		// chain without masking the original failure.
		ag := *s.agent
		ag.Status = postgrest.AgentStatusStale
		ag.LastHeartbeatAt = s.lastSuccessAtTime()
		if werr := s.writer.UpsertAgent(ctx, ag); werr != nil {
			s.logger.Warn("heartbeat stale write failed", "error", werr.Error())
			return fmt.Errorf("%w (stale write: %v)", err, werr)
		}
		s.logger.Info("heartbeat agent marked stale", "workspace_id", s.workspaceID)
	}
	return err
}

func (s *Scheduler) lastSuccessAtTime() time.Time {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.lastSuccessAt
}

// Run beats immediately, then once per Interval measured on the
// configured clock, until ctx is cancelled. Failed beats are logged
// and counted; they never stop the schedule. Run returns ctx.Err().
func (s *Scheduler) Run(ctx context.Context) error {
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := s.Beat(ctx); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			s.logger.Warn("heartbeat beat failed; schedule continues", "error", err.Error())
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-s.clk.After(s.interval):
		}
	}
}

// Shutdown performs the explicit session-shutdown liveness write: the
// configured agent, when any, is written with status attention_needed
// (deliberately stopped, needs a human or a fresh session — never a
// completed task state). It is idempotent. Without a configured agent
// it only records the local transition. The caller supplies the
// context, typically a short timeout derived from a fresh context
// during process shutdown.
func (s *Scheduler) Shutdown(ctx context.Context) error {
	s.mu.Lock()
	if s.shutdownWritten {
		s.mu.Unlock()
		return nil
	}
	s.shutdownWritten = true
	if s.agent != nil {
		s.agentStatus = postgrest.AgentStatusAttentionNeeded
	}
	agent := s.agent
	last := s.lastSuccessAt
	s.mu.Unlock()

	if agent == nil {
		return nil
	}
	ag := *agent
	ag.Status = postgrest.AgentStatusAttentionNeeded
	ag.LastHeartbeatAt = last
	if err := s.writer.UpsertAgent(ctx, ag); err != nil {
		s.logger.Warn("heartbeat shutdown write failed", "error", err.Error())
		return fmt.Errorf("heartbeat: shutdown write: %w", err)
	}
	s.logger.Info("heartbeat shutdown written", "workspace_id", s.workspaceID)
	return nil
}

// Stats returns the current counters snapshot.
func (s *Scheduler) Stats() Stats {
	s.mu.Lock()
	defer s.mu.Unlock()
	return Stats{
		Beats:               s.beats,
		Failures:            s.failures,
		ConsecutiveFailures: s.consecutiveFailures,
		LastSuccessAt:       s.lastSuccessAt,
		LastFailureAt:       s.lastFailureAt,
		LastError:           s.lastError,
		AgentStatus:         s.agentStatus,
		Interval:            s.interval,
		MissedThreshold:     s.missedThreshold,
	}
}

// HealthComponents returns a single-component status map for the
// health endpoint.
func (s *Scheduler) HealthComponents() map[string]string {
	st := s.Stats()
	status := "ok"
	if st.ConsecutiveFailures > 0 {
		status = fmt.Sprintf("degraded:failures=%d", st.ConsecutiveFailures)
	}
	if st.AgentStatus == postgrest.AgentStatusStale {
		status = "stale"
	}
	if st.AgentStatus == postgrest.AgentStatusAttentionNeeded {
		status = "attention_needed"
	}
	return map[string]string{
		"heartbeat": fmt.Sprintf("%s beats=%d failures=%d interval=%s agent=%s",
			status, st.Beats, st.Failures, st.Interval.String(), emptyAs(st.AgentStatus, "none")),
	}
}

func emptyAs(s, fallback string) string {
	if strings.TrimSpace(s) == "" {
		return fallback
	}
	return s
}

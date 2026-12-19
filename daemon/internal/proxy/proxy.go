// Package proxy implements the daemon-side domain operations the
// extension proxies to the database: agent registry/liveness, task
// lifecycle, dependency edges, question create/read and the blocking
// question wait, and the minimal workspace/plan/inbox reads. The
// configured PostgREST credential is used only inside
// the store client; this package never receives or logs credential
// values, and every store failure is returned wrapped so callers
// can surface a redacted upstream error.
//
// Mutations validate fully before any write (state machine, blocked
// rule, evidence-reference boundary — see validate.go), then append
// exactly one audit activity row to events. Agent liveness writes
// touch only the agents row: silence or shutdown is never converted
// into a task state.
package proxy

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"togethercode/daemon/internal/clock"
	"togethercode/daemon/internal/postgrest"
)

// Audit event kinds appended on each mutation type.
const (
	EventAgentRegistered  = "agent.registered"
	EventAgentHeartbeat   = "agent.heartbeat"
	EventAgentShutdown    = "agent.shutdown"
	EventTaskCreated      = "task.created"
	EventTaskUpdated      = "task.updated"
	EventTaskTransitioned = "task.transitioned"
	EventDependencyAdded  = "task.dependency_added"
	EventQuestionCreated  = "question.created"
)

// Store is the PostgREST surface the service needs. The postgrest
// client satisfies it.
type Store interface {
	RegisterAgent(ctx context.Context, ag postgrest.AgentUpsert) (postgrest.AgentRow, error)
	PatchAgent(ctx context.Context, workspaceID, agentID string, fields map[string]any) (postgrest.AgentRow, error)
	InsertTask(ctx context.Context, in postgrest.TaskInsert) (postgrest.TaskRow, error)
	GetTask(ctx context.Context, workspaceID string, id int64) (postgrest.TaskRow, error)
	ListTasks(ctx context.Context, workspaceID string, f postgrest.TaskFilter) ([]postgrest.TaskRow, error)
	PatchTask(ctx context.Context, workspaceID string, id int64, expectedState string, fields map[string]any) (postgrest.TaskRow, error)
	ListDependencies(ctx context.Context, workspaceID string) ([]postgrest.DependencyRow, error)
	InsertDependency(ctx context.Context, workspaceID string, taskID, dependsOnTaskID int64) (postgrest.DependencyRow, error)
	GetWorkspace(ctx context.Context, workspaceID string) (postgrest.WorkspaceRow, error)
	ListPlans(ctx context.Context, workspaceID string, f postgrest.PlanFilter) ([]postgrest.PlanRow, error)
	GetPlan(ctx context.Context, workspaceID string, id int64) (postgrest.PlanRow, error)
	ListInbox(ctx context.Context, workspaceID string, f postgrest.InboxFilter) ([]postgrest.InboxRow, error)
	GetInbox(ctx context.Context, workspaceID string, id int64) (postgrest.InboxRow, error)
	InsertQuestion(ctx context.Context, in postgrest.QuestionInsert) (postgrest.QuestionRow, error)
	GetQuestion(ctx context.Context, workspaceID string, id int64) (postgrest.QuestionRow, error)
	AppendEvent(ctx context.Context, workspaceID, eventID, kind string, payload map[string]any) error
}

// Config configures a Service. Store and WorkspaceID are required:
// the daemon serves exactly one workspace, and every operation is
// scoped to it.
type Config struct {
	Store       Store
	WorkspaceID string
	// Now supplies timestamps for liveness writes; default time.Now.
	// When Clock is set, Clock supplies the current time instead and
	// Now is ignored.
	Now func() time.Time
	// Clock supplies the current time and wait timers. The blocking
	// question wait arms its deadline on this clock, so tests inject
	// a fake clock and advance it instead of sleeping. Nil uses the
	// wall clock (with Now as the time source when set).
	Clock clock.Clock
	// NewEventID mints audit event ids; default random hex ids.
	NewEventID func() string
	Logger     *slog.Logger
}

// Service is the domain proxy operations surface.
type Service struct {
	store      Store
	ws         string
	now        func() time.Time
	clk        clock.Clock
	waiters    *questionWaiters
	newEventID func() string
	logger     *slog.Logger
}

// New validates cfg and returns a Service.
func New(cfg Config) (*Service, error) {
	if cfg.Store == nil {
		return nil, fmt.Errorf("proxy: store is required: %w", ErrInvalidConfig)
	}
	ws, err := validID("workspace_id", cfg.WorkspaceID)
	if err != nil {
		return nil, fmt.Errorf("proxy: workspace_id is invalid: %w", ErrInvalidConfig)
	}
	clk := cfg.Clock
	if clk == nil {
		if cfg.Now != nil {
			clk = nowClock{now: cfg.Now}
		} else {
			clk = clock.Real{}
		}
	}
	now := cfg.Now
	if clk != nil && cfg.Clock != nil {
		now = clk.Now
	}
	if now == nil {
		now = time.Now
	}
	newID := cfg.NewEventID
	if newID == nil {
		newID = randomEventID
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	return &Service{
		store: cfg.Store, ws: ws, now: now, clk: clk,
		waiters: newQuestionWaiters(), newEventID: newID, logger: logger,
	}, nil
}

// WorkspaceID returns the bound workspace.
func (s *Service) WorkspaceID() string { return s.ws }

// nowClock adapts a plain time function to clock.Clock with real
// timers, so callers that inject Now keep working unchanged.
type nowClock struct{ now func() time.Time }

func (c nowClock) Now() time.Time { return c.now() }

func (c nowClock) After(d time.Duration) <-chan time.Time { return time.After(d) }

func randomEventID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		// Unreachable on supported platforms; fall back to a
		// time-derived id rather than failing the operation. The
		// store still enforces per-workspace uniqueness.
		return fmt.Sprintf("evt-%d", time.Now().UnixNano())
	}
	return "evt-" + hex.EncodeToString(b[:])
}

// checkWorkspace enforces the single-workspace binding: a caller may
// echo workspace_id, but a value naming another workspace is
// rejected before any store call.
func (s *Service) checkWorkspace(workspaceID string) error {
	workspaceID = strings.TrimSpace(workspaceID)
	if workspaceID == "" {
		return nil
	}
	if _, err := validID("workspace_id", workspaceID); err != nil {
		return err
	}
	if workspaceID != s.ws {
		return invalidf("workspace_id does not match this daemon workspace")
	}
	return nil
}

func wrapStore(op string, err error) error {
	if errors.Is(err, postgrest.ErrNotFound) {
		return fmt.Errorf("proxy: %s: %w: %w", op, ErrNotFound, err)
	}
	return fmt.Errorf("proxy: %s: %w", op, err)
}

func (s *Service) appendAudit(ctx context.Context, kind string, payload map[string]any) error {
	if payload == nil {
		payload = map[string]any{}
	}
	payload["workspace_id"] = s.ws
	eventID := strings.TrimSpace(s.newEventID())
	if eventID == "" {
		eventID = randomEventID()
	}
	if err := s.store.AppendEvent(ctx, s.ws, eventID, kind, payload); err != nil {
		return fmt.Errorf("proxy: audit event %s: %w", kind, err)
	}
	return nil
}

// --- Agent operations ---

// RegisterAgentInput identifies one agent session. AgentID defaults
// to SessionID when omitted (the session is the identity the
// extension has); WorkspaceID, when supplied, must match the bound
// workspace.
type RegisterAgentInput struct {
	WorkspaceID string
	AgentID     string
	SessionID   string
	Role        string
}

// HeartbeatAgentInput identifies one live agent session.
type HeartbeatAgentInput struct {
	WorkspaceID string
	AgentID     string
	SessionID   string
}

// ShutdownAgentInput identifies one explicitly shutting-down session.
type ShutdownAgentInput struct {
	WorkspaceID string
	AgentID     string
	SessionID   string
	// Status is attention_needed (default), offline, or stale.
	Status string
}

func resolveAgentID(agentID, sessionID string) (string, string, error) {
	sessionID = strings.TrimSpace(sessionID)
	if sessionID != "" {
		var err error
		sessionID, err = validSessionID(sessionID)
		if err != nil {
			return "", "", err
		}
	}
	agentID = strings.TrimSpace(agentID)
	if agentID != "" {
		var err error
		agentID, err = validID("agent_id", agentID)
		if err != nil {
			return "", "", err
		}
	}
	if agentID == "" {
		agentID = sessionID
	}
	if agentID == "" {
		return "", "", invalidf("agent_id or session_id is required")
	}
	return agentID, sessionID, nil
}

// RegisterAgent upserts the agent identity as online with the
// current session and liveness timestamp, then audits the
// registration.
func (s *Service) RegisterAgent(ctx context.Context, in RegisterAgentInput) (postgrest.AgentRow, error) {
	if err := s.checkWorkspace(in.WorkspaceID); err != nil {
		return postgrest.AgentRow{}, err
	}
	sessionID, err := validSessionID(in.SessionID)
	if err != nil {
		return postgrest.AgentRow{}, err
	}
	agentID, _, err := resolveAgentID(in.AgentID, sessionID)
	if err != nil {
		return postgrest.AgentRow{}, err
	}
	role := strings.TrimSpace(in.Role)
	if role != "main" && role != "subagent" {
		return postgrest.AgentRow{}, invalidf("role must be main or subagent")
	}
	row, err := s.store.RegisterAgent(ctx, postgrest.AgentUpsert{
		WorkspaceID:     s.ws,
		AgentID:         agentID,
		Role:            role,
		SessionID:       sessionID,
		Status:          postgrest.AgentStatusOnline,
		LastHeartbeatAt: s.now().UTC(),
	})
	if err != nil {
		return postgrest.AgentRow{}, wrapStore("register agent", err)
	}
	if err := s.appendAudit(ctx, EventAgentRegistered, map[string]any{
		"agent_id":   agentID,
		"session_id": sessionID,
		"role":       role,
		"status":     postgrest.AgentStatusOnline,
	}); err != nil {
		return postgrest.AgentRow{}, err
	}
	return row, nil
}

// HeartbeatAgent stamps one registered agent online with a fresh
// liveness timestamp (and its current session, when supplied).
// An unknown agent is ErrNotFound: heartbeat never creates an
// identity implicitly.
func (s *Service) HeartbeatAgent(ctx context.Context, in HeartbeatAgentInput) (postgrest.AgentRow, error) {
	if err := s.checkWorkspace(in.WorkspaceID); err != nil {
		return postgrest.AgentRow{}, err
	}
	agentID, sessionID, err := resolveAgentID(in.AgentID, in.SessionID)
	if err != nil {
		return postgrest.AgentRow{}, err
	}
	fields := map[string]any{
		"status":            postgrest.AgentStatusOnline,
		"last_heartbeat_at": s.now().UTC().Format(time.RFC3339),
	}
	if sessionID != "" {
		fields["session_id"] = sessionID
	}
	row, err := s.store.PatchAgent(ctx, s.ws, agentID, fields)
	if err != nil {
		return postgrest.AgentRow{}, wrapStore("heartbeat agent", err)
	}
	payload := map[string]any{"agent_id": agentID, "status": postgrest.AgentStatusOnline}
	if sessionID != "" {
		payload["session_id"] = sessionID
	}
	if err := s.appendAudit(ctx, EventAgentHeartbeat, payload); err != nil {
		return postgrest.AgentRow{}, err
	}
	return row, nil
}

// ShutdownAgent records an explicit session shutdown: the agent
// moves to attention_needed by default (or offline/stale when
// requested). This writes only the agents row — it never infers a
// task state, and in particular never marks work done.
func (s *Service) ShutdownAgent(ctx context.Context, in ShutdownAgentInput) (postgrest.AgentRow, error) {
	if err := s.checkWorkspace(in.WorkspaceID); err != nil {
		return postgrest.AgentRow{}, err
	}
	agentID, sessionID, err := resolveAgentID(in.AgentID, in.SessionID)
	if err != nil {
		return postgrest.AgentRow{}, err
	}
	status := strings.TrimSpace(in.Status)
	if status == "" {
		status = postgrest.AgentStatusAttentionNeeded
	}
	switch status {
	case postgrest.AgentStatusAttentionNeeded, postgrest.AgentStatusOffline, postgrest.AgentStatusStale:
	default:
		return postgrest.AgentRow{}, invalidf("shutdown status must be attention_needed, offline, or stale")
	}
	fields := map[string]any{"status": status}
	if sessionID != "" {
		fields["session_id"] = sessionID
	}
	row, err := s.store.PatchAgent(ctx, s.ws, agentID, fields)
	if err != nil {
		return postgrest.AgentRow{}, wrapStore("shutdown agent", err)
	}
	payload := map[string]any{"agent_id": agentID, "status": status}
	if sessionID != "" {
		payload["session_id"] = sessionID
	}
	if err := s.appendAudit(ctx, EventAgentShutdown, payload); err != nil {
		return postgrest.AgentRow{}, err
	}
	return row, nil
}

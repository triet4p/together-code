// Typed row reads and representation-returning writes used by the
// domain proxy operations. Every method goes through the same retry,
// header, and redaction path as the liveness writes in client.go:
// credentials live only in request headers, error bodies are
// snippet-truncated and redacted, and transient failures retry with
// backoff while auth/validation failures do not.
//
// Patch methods take a caller-built field map but enforce a column
// whitelist here, so a caller bug cannot persist a column outside the
// operational-metadata schema (in particular, no body-shaped column
// exists on these tables and none can be introduced through a patch).
package postgrest

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// AgentRow is one agents row as stored.
type AgentRow struct {
	ID              int64      `json:"id"`
	WorkspaceID     string     `json:"workspace_id"`
	AgentID         string     `json:"agent_id"`
	Role            string     `json:"role"`
	SessionID       *string    `json:"session_id"`
	Status          string     `json:"status"`
	LastHeartbeatAt *time.Time `json:"last_heartbeat_at"`
	CreatedAt       time.Time  `json:"created_at"`
	UpdatedAt       time.Time  `json:"updated_at"`
}

// TaskRow is one tasks row as stored. Evidence fields are references
// only (link/id/digest); the schema has no body column to decode.
type TaskRow struct {
	ID                int64     `json:"id"`
	WorkspaceID       string    `json:"workspace_id"`
	PlanID            *int64    `json:"plan_id"`
	Title             string    `json:"title"`
	State             string    `json:"state"`
	AssigneeAgentID   *string   `json:"assignee_agent_id"`
	BlockedReason     *string   `json:"blocked_reason"`
	BlockedNextAction *string   `json:"blocked_next_action"`
	EvidenceLink      *string   `json:"evidence_link"`
	EvidenceRefID     *string   `json:"evidence_ref_id"`
	EvidenceDigest    *string   `json:"evidence_digest"`
	CreatedAt         time.Time `json:"created_at"`
	UpdatedAt         time.Time `json:"updated_at"`
}

// DependencyRow is one task_dependencies edge row.
type DependencyRow struct {
	ID              int64     `json:"id"`
	WorkspaceID     string    `json:"workspace_id"`
	TaskID          int64     `json:"task_id"`
	DependsOnTaskID int64     `json:"depends_on_task_id"`
	CreatedAt       time.Time `json:"created_at"`
	UpdatedAt       time.Time `json:"updated_at"`
}

// WorkspaceRow is one workspaces registry row.
type WorkspaceRow struct {
	ID          string    `json:"id"`
	DisplayName string    `json:"display_name"`
	CreatedAt   time.Time `json:"created_at"`
	UpdatedAt   time.Time `json:"updated_at"`
}

// PlanRow is one plans row.
type PlanRow struct {
	ID          int64     `json:"id"`
	WorkspaceID string    `json:"workspace_id"`
	Title       string    `json:"title"`
	Status      string    `json:"status"`
	CreatedAt   time.Time `json:"created_at"`
	UpdatedAt   time.Time `json:"updated_at"`
}

// InboxRow is one inbox row.
type InboxRow struct {
	ID              int64      `json:"id"`
	WorkspaceID     string     `json:"workspace_id"`
	TargetAgentID   *string    `json:"target_agent_id"`
	TargetSessionID *string    `json:"target_session_id"`
	Message         string     `json:"message"`
	DedupKey        string     `json:"dedup_key"`
	Status          string     `json:"status"`
	DeliveredAt     *time.Time `json:"delivered_at"`
	AckedAt         *time.Time `json:"acked_at"`
	CreatedAt       time.Time  `json:"created_at"`
	UpdatedAt       time.Time  `json:"updated_at"`
}

// QuestionRow is one questions row as stored. Answer is present only
// on an answered row; the schema check requires answer and
// answered_at whenever status is answered.
type QuestionRow struct {
	ID            int64      `json:"id"`
	WorkspaceID   string     `json:"workspace_id"`
	AskingAgentID *string    `json:"asking_agent_id"`
	SessionID     *string    `json:"session_id"`
	Prompt        string     `json:"prompt"`
	Status        string     `json:"status"`
	Answer        *string    `json:"answer"`
	TimeoutAt     *time.Time `json:"timeout_at"`
	AnsweredAt    *time.Time `json:"answered_at"`
	CreatedAt     time.Time  `json:"created_at"`
	UpdatedAt     time.Time  `json:"updated_at"`
}

// TaskInsert is a tasks insert. Nil pointer fields are omitted from
// the body; created_at/updated_at are database-maintained.
type TaskInsert struct {
	WorkspaceID       string
	Title             string
	State             string
	PlanID            *int64
	AssigneeAgentID   *string
	BlockedReason     *string
	BlockedNextAction *string
	EvidenceLink      *string
	EvidenceRefID     *string
	EvidenceDigest    *string
}

// TaskFilter narrows a task list. Empty fields match everything.
type TaskFilter struct {
	State           string
	AssigneeAgentID string
	PlanID          *int64
	Limit           int
}

// PlanFilter narrows a plan list.
type PlanFilter struct {
	Status string
	Limit  int
}

// InboxFilter narrows an inbox list.
type InboxFilter struct {
	Status string
	Limit  int
}

// QuestionInsert is a questions insert. Nil pointer fields are
// omitted from the body; the row is created pending with no answer,
// and created_at/updated_at are database-maintained.
type QuestionInsert struct {
	WorkspaceID   string
	AskingAgentID *string
	SessionID     *string
	Prompt        string
	TimeoutAt     *time.Time
}

var (
	taskPatchColumns = map[string]bool{
		"title": true, "state": true, "plan_id": true,
		"assignee_agent_id": true,
		"blocked_reason":    true, "blocked_next_action": true,
		"evidence_link": true, "evidence_ref_id": true, "evidence_digest": true,
	}
	agentPatchColumns = map[string]bool{
		"role": true, "session_id": true, "status": true, "last_heartbeat_at": true,
	}
)

// maxListLimit bounds any single list read.
const maxListLimit = 500

// RegisterAgent upserts one agent row by (workspace_id, agent_id) and
// returns the stored row.
func (c *Client) RegisterAgent(ctx context.Context, ag AgentUpsert) (AgentRow, error) {
	row, err := agentUpsertRow(ag)
	if err != nil {
		return AgentRow{}, err
	}
	body, err := json.Marshal(row)
	if err != nil {
		return AgentRow{}, fmt.Errorf("postgrest: marshal agent upsert: %w", err)
	}
	respBody, err := c.doReturning(ctx, http.MethodPost, "agents", "on_conflict=workspace_id,agent_id", body, "resolution=merge-duplicates,return=representation")
	if err != nil {
		return AgentRow{}, err
	}
	return singleRow[AgentRow](respBody, "agents")
}

// PatchAgent patches one agent row by (workspace_id, agent_id) and
// returns the stored row. Zero matched rows is ErrNotFound.
func (c *Client) PatchAgent(ctx context.Context, workspaceID, agentID string, fields map[string]any) (AgentRow, error) {
	if err := validatePatchColumns(fields, agentPatchColumns, "agents"); err != nil {
		return AgentRow{}, err
	}
	workspaceID = strings.TrimSpace(workspaceID)
	agentID = strings.TrimSpace(agentID)
	if workspaceID == "" || agentID == "" {
		return AgentRow{}, fmt.Errorf("postgrest: patch agent identity is required: %w", errInvalidValue)
	}
	body, err := json.Marshal(fields)
	if err != nil {
		return AgentRow{}, fmt.Errorf("postgrest: marshal agent patch: %w", err)
	}
	q := url.Values{
		"workspace_id": {"eq." + workspaceID},
		"agent_id":     {"eq." + agentID},
	}.Encode()
	respBody, err := c.doReturning(ctx, http.MethodPatch, "agents", q, body, "return=representation")
	if err != nil {
		return AgentRow{}, err
	}
	return singleRow[AgentRow](respBody, "agents")
}

// InsertTask creates one task row and returns the stored row.
func (c *Client) InsertTask(ctx context.Context, in TaskInsert) (TaskRow, error) {
	ws := strings.TrimSpace(in.WorkspaceID)
	title := strings.TrimSpace(in.Title)
	if ws == "" {
		return TaskRow{}, fmt.Errorf("postgrest: task workspace_id is required: %w", errInvalidValue)
	}
	if title == "" {
		return TaskRow{}, fmt.Errorf("postgrest: task title is required: %w", errInvalidValue)
	}
	row := map[string]any{
		"workspace_id": ws,
		"title":        title,
		"state":        in.State,
	}
	if in.PlanID != nil {
		row["plan_id"] = *in.PlanID
	}
	setStr := func(key string, p *string) {
		if p != nil {
			row[key] = *p
		}
	}
	setStr("assignee_agent_id", in.AssigneeAgentID)
	setStr("blocked_reason", in.BlockedReason)
	setStr("blocked_next_action", in.BlockedNextAction)
	setStr("evidence_link", in.EvidenceLink)
	setStr("evidence_ref_id", in.EvidenceRefID)
	setStr("evidence_digest", in.EvidenceDigest)
	body, err := json.Marshal(row)
	if err != nil {
		return TaskRow{}, fmt.Errorf("postgrest: marshal task insert: %w", err)
	}
	respBody, err := c.doReturning(ctx, http.MethodPost, "tasks", "", body, "return=representation")
	if err != nil {
		return TaskRow{}, err
	}
	return singleRow[TaskRow](respBody, "tasks")
}

// GetTask reads one task by (workspace_id, id).
func (c *Client) GetTask(ctx context.Context, workspaceID string, id int64) (TaskRow, error) {
	q := workspaceQuery(workspaceID)
	q.Set("id", "eq."+strconv.FormatInt(id, 10))
	q.Set("limit", "1")
	rows, err := listRows[TaskRow](c, ctx, "tasks", q)
	if err != nil {
		return TaskRow{}, err
	}
	if len(rows) == 0 {
		return TaskRow{}, fmt.Errorf("postgrest: task %d: %w", id, ErrNotFound)
	}
	return rows[0], nil
}

// ListTasks reads tasks in one workspace, oldest id first.
func (c *Client) ListTasks(ctx context.Context, workspaceID string, f TaskFilter) ([]TaskRow, error) {
	q := workspaceQuery(workspaceID)
	if f.State != "" {
		q.Set("state", "eq."+f.State)
	}
	if f.AssigneeAgentID != "" {
		q.Set("assignee_agent_id", "eq."+f.AssigneeAgentID)
	}
	if f.PlanID != nil {
		q.Set("plan_id", "eq."+strconv.FormatInt(*f.PlanID, 10))
	}
	q.Set("limit", strconv.Itoa(clampLimit(f.Limit)))
	return listRows[TaskRow](c, ctx, "tasks", q)
}

// PatchTask patches one task by (workspace_id, id). When
// expectedState is non-empty the patch additionally requires the
// stored state to equal it (optimistic concurrency: a concurrent
// transition makes the patch match zero rows, reported as
// ErrNotFound). Zero matched rows is ErrNotFound.
func (c *Client) PatchTask(ctx context.Context, workspaceID string, id int64, expectedState string, fields map[string]any) (TaskRow, error) {
	if err := validatePatchColumns(fields, taskPatchColumns, "tasks"); err != nil {
		return TaskRow{}, err
	}
	if id <= 0 {
		return TaskRow{}, fmt.Errorf("postgrest: patch task id is required: %w", errInvalidValue)
	}
	body, err := json.Marshal(fields)
	if err != nil {
		return TaskRow{}, fmt.Errorf("postgrest: marshal task patch: %w", err)
	}
	q := workspaceQuery(workspaceID)
	q.Set("id", "eq."+strconv.FormatInt(id, 10))
	if expectedState != "" {
		q.Set("state", "eq."+expectedState)
	}
	respBody, err := c.doReturning(ctx, http.MethodPatch, "tasks", q.Encode(), body, "return=representation")
	if err != nil {
		return TaskRow{}, err
	}
	return singleRow[TaskRow](respBody, "tasks")
}

// ListDependencies reads dependency edges in one workspace, oldest
// first, capped at the list bound.
func (c *Client) ListDependencies(ctx context.Context, workspaceID string) ([]DependencyRow, error) {
	q := workspaceQuery(workspaceID)
	q.Set("limit", strconv.Itoa(maxListLimit*2))
	return listRows[DependencyRow](c, ctx, "task_dependencies", q)
}

// InsertDependency creates one dependency edge and returns the row.
func (c *Client) InsertDependency(ctx context.Context, workspaceID string, taskID, dependsOnTaskID int64) (DependencyRow, error) {
	body, err := json.Marshal(map[string]any{
		"workspace_id":       strings.TrimSpace(workspaceID),
		"task_id":            taskID,
		"depends_on_task_id": dependsOnTaskID,
	})
	if err != nil {
		return DependencyRow{}, fmt.Errorf("postgrest: marshal dependency insert: %w", err)
	}
	respBody, err := c.doReturning(ctx, http.MethodPost, "task_dependencies", "", body, "return=representation")
	if err != nil {
		return DependencyRow{}, err
	}
	return singleRow[DependencyRow](respBody, "task_dependencies")
}

// GetWorkspace reads one workspace registry row by id.
func (c *Client) GetWorkspace(ctx context.Context, workspaceID string) (WorkspaceRow, error) {
	q := url.Values{"id": {"eq." + strings.TrimSpace(workspaceID)}, "limit": {"1"}}
	rows, err := listRows[WorkspaceRow](c, ctx, "workspaces", q)
	if err != nil {
		return WorkspaceRow{}, err
	}
	if len(rows) == 0 {
		return WorkspaceRow{}, fmt.Errorf("postgrest: workspace: %w", ErrNotFound)
	}
	return rows[0], nil
}

// ListPlans reads plans in one workspace, oldest id first.
func (c *Client) ListPlans(ctx context.Context, workspaceID string, f PlanFilter) ([]PlanRow, error) {
	q := workspaceQuery(workspaceID)
	if f.Status != "" {
		q.Set("status", "eq."+f.Status)
	}
	q.Set("limit", strconv.Itoa(clampLimit(f.Limit)))
	return listRows[PlanRow](c, ctx, "plans", q)
}

// GetPlan reads one plan by (workspace_id, id).
func (c *Client) GetPlan(ctx context.Context, workspaceID string, id int64) (PlanRow, error) {
	q := workspaceQuery(workspaceID)
	q.Set("id", "eq."+strconv.FormatInt(id, 10))
	q.Set("limit", "1")
	rows, err := listRows[PlanRow](c, ctx, "plans", q)
	if err != nil {
		return PlanRow{}, err
	}
	if len(rows) == 0 {
		return PlanRow{}, fmt.Errorf("postgrest: plan %d: %w", id, ErrNotFound)
	}
	return rows[0], nil
}

// ListInbox reads inbox rows in one workspace, oldest id first.
func (c *Client) ListInbox(ctx context.Context, workspaceID string, f InboxFilter) ([]InboxRow, error) {
	q := workspaceQuery(workspaceID)
	if f.Status != "" {
		q.Set("status", "eq."+f.Status)
	}
	q.Set("limit", strconv.Itoa(clampLimit(f.Limit)))
	return listRows[InboxRow](c, ctx, "inbox", q)
}

// GetInbox reads one inbox row by (workspace_id, id).
func (c *Client) GetInbox(ctx context.Context, workspaceID string, id int64) (InboxRow, error) {
	q := workspaceQuery(workspaceID)
	q.Set("id", "eq."+strconv.FormatInt(id, 10))
	q.Set("limit", "1")
	rows, err := listRows[InboxRow](c, ctx, "inbox", q)
	if err != nil {
		return InboxRow{}, err
	}
	if len(rows) == 0 {
		return InboxRow{}, fmt.Errorf("postgrest: inbox %d: %w", id, ErrNotFound)
	}
	return rows[0], nil
}

// InsertQuestion creates one question row and returns the stored row.
func (c *Client) InsertQuestion(ctx context.Context, in QuestionInsert) (QuestionRow, error) {
	ws := strings.TrimSpace(in.WorkspaceID)
	prompt := strings.TrimSpace(in.Prompt)
	if ws == "" {
		return QuestionRow{}, fmt.Errorf("postgrest: question workspace_id is required: %w", errInvalidValue)
	}
	if prompt == "" {
		return QuestionRow{}, fmt.Errorf("postgrest: question prompt is required: %w", errInvalidValue)
	}
	row := map[string]any{
		"workspace_id": ws,
		"prompt":       prompt,
	}
	setStr := func(key string, p *string) {
		if p != nil {
			row[key] = *p
		}
	}
	setStr("asking_agent_id", in.AskingAgentID)
	setStr("session_id", in.SessionID)
	if in.TimeoutAt != nil {
		row["timeout_at"] = in.TimeoutAt.UTC().Format(time.RFC3339Nano)
	}
	body, err := json.Marshal(row)
	if err != nil {
		return QuestionRow{}, fmt.Errorf("postgrest: marshal question insert: %w", err)
	}
	respBody, err := c.doReturning(ctx, http.MethodPost, "questions", "", body, "return=representation")
	if err != nil {
		return QuestionRow{}, err
	}
	return singleRow[QuestionRow](respBody, "questions")
}

// GetQuestion reads one question by (workspace_id, id).
func (c *Client) GetQuestion(ctx context.Context, workspaceID string, id int64) (QuestionRow, error) {
	q := workspaceQuery(workspaceID)
	q.Set("id", "eq."+strconv.FormatInt(id, 10))
	q.Set("limit", "1")
	rows, err := listRows[QuestionRow](c, ctx, "questions", q)
	if err != nil {
		return QuestionRow{}, err
	}
	if len(rows) == 0 {
		return QuestionRow{}, fmt.Errorf("postgrest: question %d: %w", id, ErrNotFound)
	}
	return rows[0], nil
}

// AppendEvent inserts one audit activity row into events. The caller
// owns event_id uniqueness within the workspace. Payload must be a
// JSON object per the schema check.
func (c *Client) AppendEvent(ctx context.Context, workspaceID, eventID, kind string, payload map[string]any) error {
	if strings.TrimSpace(eventID) == "" {
		return fmt.Errorf("postgrest: event event_id is required: %w", errInvalidValue)
	}
	if strings.TrimSpace(kind) == "" {
		return fmt.Errorf("postgrest: event kind is required: %w", errInvalidValue)
	}
	if payload == nil {
		payload = map[string]any{}
	}
	body, err := json.Marshal(map[string]any{
		"workspace_id": strings.TrimSpace(workspaceID),
		"event_id":     strings.TrimSpace(eventID),
		"kind":         strings.TrimSpace(kind),
		"payload":      payload,
	})
	if err != nil {
		return fmt.Errorf("postgrest: marshal event insert: %w", err)
	}
	return c.do(ctx, http.MethodPost, "events", "", body, "return=minimal")
}

func listRows[T any](c *Client, ctx context.Context, table string, q url.Values) ([]T, error) {
	q.Set("order", "id.asc")
	respBody, err := c.doReturning(ctx, http.MethodGet, table, q.Encode(), nil, "")
	if err != nil {
		return nil, err
	}
	var rows []T
	if err := json.Unmarshal(respBody, &rows); err != nil {
		return nil, fmt.Errorf("postgrest: decode %s list: %w", table, ErrTransport)
	}
	if rows == nil {
		rows = []T{}
	}
	return rows, nil
}

func singleRow[T any](body []byte, table string) (T, error) {
	var zero T
	var rows []T
	if err := json.Unmarshal(body, &rows); err != nil {
		return zero, fmt.Errorf("postgrest: decode %s row: %w", table, ErrTransport)
	}
	if len(rows) == 0 {
		return zero, fmt.Errorf("postgrest: %s row: %w", table, ErrNotFound)
	}
	return rows[0], nil
}

func workspaceQuery(workspaceID string) url.Values {
	return url.Values{"workspace_id": {"eq." + strings.TrimSpace(workspaceID)}}
}

func clampLimit(limit int) int {
	if limit <= 0 {
		return 100
	}
	if limit > maxListLimit {
		return maxListLimit
	}
	return limit
}

func validatePatchColumns(fields map[string]any, allowed map[string]bool, table string) error {
	if len(fields) == 0 {
		return fmt.Errorf("postgrest: %s patch has no fields: %w", table, errInvalidValue)
	}
	for key := range fields {
		if !allowed[key] {
			return fmt.Errorf("postgrest: %s patch column %q is not writable: %w", table, key, errInvalidValue)
		}
	}
	return nil
}

// agentUpsertRow validates an AgentUpsert and builds its wire row.
// Shared by the minimal upsert and the returning register path.
func agentUpsertRow(ag AgentUpsert) (map[string]any, error) {
	workspaceID := strings.TrimSpace(ag.WorkspaceID)
	agentID := strings.TrimSpace(ag.AgentID)
	role := strings.TrimSpace(ag.Role)
	status := strings.TrimSpace(ag.Status)
	if workspaceID == "" {
		return nil, fmt.Errorf("postgrest: agent workspace_id is required: %w", errInvalidValue)
	}
	if agentID == "" {
		return nil, fmt.Errorf("postgrest: agent agent_id is required: %w", errInvalidValue)
	}
	if role != "main" && role != "subagent" {
		return nil, fmt.Errorf("postgrest: agent role %q is not main/subagent: %w", role, errInvalidValue)
	}
	switch status {
	case AgentStatusOnline, AgentStatusStale, AgentStatusAttentionNeeded, AgentStatusOffline:
	default:
		return nil, fmt.Errorf("postgrest: agent status %q is not a known liveness state: %w", status, errInvalidValue)
	}
	row := map[string]any{
		"workspace_id": workspaceID,
		"agent_id":     agentID,
		"role":         role,
		"status":       status,
	}
	if session := strings.TrimSpace(ag.SessionID); session != "" {
		row["session_id"] = session
	}
	if !ag.LastHeartbeatAt.IsZero() {
		row["last_heartbeat_at"] = ag.LastHeartbeatAt.UTC().Format(time.RFC3339)
	}
	return row, nil
}

// Task lifecycle and minimal read operations for the domain proxy.
//
// Create/update validate daemon-side before any write (transition
// table, blocked rule, evidence-reference boundary — see
// validate.go), then issue a single PostgREST write guarded by the
// state read during validation, then append one audit event. Done
// therefore closes in one call: state (plus any evidence refs) land
// in the same patch.
package proxy

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"togethercode/daemon/internal/postgrest"
)

// CreateTaskInput creates one task. Pointer fields distinguish
// absent from an explicit value; for evidence and assignee an
// explicit empty string on update means clear, while on create it
// is rejected by the same validators (there is nothing to clear).
type CreateTaskInput struct {
	WorkspaceID       string
	Title             string
	State             string // empty defaults to pending
	PlanID            *int64
	AssigneeAgentID   *string
	BlockedReason     *string
	BlockedNextAction *string
	EvidenceLink      *string
	EvidenceRefID     *string
	EvidenceDigest    *string
}

// UpdateTaskInput patches one task. Nil pointers leave the stored
// value; non-nil evidence/assignee values replace it (empty clears).
type UpdateTaskInput struct {
	WorkspaceID       string
	Title             *string
	State             *string
	PlanID            *int64
	AssigneeAgentID   *string
	BlockedReason     *string
	BlockedNextAction *string
	EvidenceLink      *string
	EvidenceRefID     *string
	EvidenceDigest    *string
}

// TaskFilter narrows ListTasks. Limit <= 0 uses the store default.
type TaskFilter struct {
	State           string
	AssigneeAgentID string
	PlanID          *int64
	Limit           int
}

// AddDependencyInput adds one edge: task depends on DependsOnTaskID.
type AddDependencyInput struct {
	WorkspaceID     string
	DependsOnTaskID int64
}

func validPlanID(p *int64) error {
	if p != nil && *p <= 0 {
		return invalidf("plan_id must be positive")
	}
	return nil
}

// validatedEvidence validates whichever evidence pointers are set
// and returns cleaned values keyed by column. Empty means clear
// (update) — create callers reject empty before this point matters
// by only passing non-empty relevant pointers through the same path
// with clear semantics disabled via allowClear=false there.
func validatedEvidence(link, refID, digest *string, allowClear bool) (map[string]any, error) {
	out := map[string]any{}
	if link != nil {
		if strings.TrimSpace(*link) == "" {
			if !allowClear {
				return nil, invalidf("evidence_link must not be empty when provided")
			}
			out["evidence_link"] = nil
		} else {
			v, err := validEvidenceLink(*link)
			if err != nil {
				return nil, err
			}
			out["evidence_link"] = v
		}
	}
	if refID != nil {
		if strings.TrimSpace(*refID) == "" {
			if !allowClear {
				return nil, invalidf("evidence_ref_id must not be empty when provided")
			}
			out["evidence_ref_id"] = nil
		} else {
			v, err := validEvidenceRefID(*refID)
			if err != nil {
				return nil, err
			}
			out["evidence_ref_id"] = v
		}
	}
	if digest != nil {
		if strings.TrimSpace(*digest) == "" {
			if !allowClear {
				return nil, invalidf("evidence_digest must not be empty when provided")
			}
			out["evidence_digest"] = nil
		} else {
			v, err := validEvidenceDigest(*digest)
			if err != nil {
				return nil, err
			}
			out["evidence_digest"] = v
		}
	}
	return out, nil
}

func evidencePtrs(m map[string]any, key string, dst **string) {
	if v, ok := m[key]; ok {
		if v == nil {
			*dst = nil
			return
		}
		s := v.(string)
		*dst = &s
	}
}

// CreateTask validates and inserts one task in an entry state
// (pending, ready, or blocked with reason + next action), then
// audits the creation.
func (s *Service) CreateTask(ctx context.Context, in CreateTaskInput) (postgrest.TaskRow, error) {
	if err := s.checkWorkspace(in.WorkspaceID); err != nil {
		return postgrest.TaskRow{}, err
	}
	title, err := validText("title", in.Title, MaxTitleLength, false)
	if err != nil {
		return postgrest.TaskRow{}, err
	}
	if title == "" {
		return postgrest.TaskRow{}, invalidf("title is required")
	}
	state := strings.TrimSpace(in.State)
	if state == "" {
		state = TaskStatePending
	}
	if !validTaskState(state) {
		return postgrest.TaskRow{}, invalidf("state is not a known task state")
	}
	if !EntryStates[state] {
		return postgrest.TaskRow{}, fmt.Errorf("proxy: state %q is not a valid initial state: %w", state, ErrInvalidTransition)
	}
	if err := validPlanID(in.PlanID); err != nil {
		return postgrest.TaskRow{}, err
	}
	var assignee *string
	if in.AssigneeAgentID != nil {
		v, err := validID("assignee_agent_id", *in.AssigneeAgentID)
		if err != nil {
			return postgrest.TaskRow{}, err
		}
		assignee = &v
	}
	ev, err := validatedEvidence(in.EvidenceLink, in.EvidenceRefID, in.EvidenceDigest, false)
	if err != nil {
		return postgrest.TaskRow{}, err
	}
	var blockedReason, blockedNext *string
	for _, f := range []struct {
		name string
		dst  **string
		src  *string
	}{
		{"blocked_reason", &blockedReason, in.BlockedReason},
		{"blocked_next_action", &blockedNext, in.BlockedNextAction},
	} {
		if f.src == nil {
			continue
		}
		v, err := validText(f.name, *f.src, MaxBlockedFieldLength, true)
		if err != nil {
			return postgrest.TaskRow{}, err
		}
		if state != TaskStateBlocked && v != "" {
			return postgrest.TaskRow{}, invalidf("%s is only valid when state is blocked", f.name)
		}
		if v != "" {
			*f.dst = &v
		}
	}
	if state == TaskStateBlocked && (blockedReason == nil || blockedNext == nil) {
		return postgrest.TaskRow{}, invalidf("blocked requires explicit blocked_reason and blocked_next_action")
	}
	insert := postgrest.TaskInsert{
		WorkspaceID:       s.ws,
		Title:             title,
		State:             state,
		PlanID:            in.PlanID,
		AssigneeAgentID:   assignee,
		BlockedReason:     blockedReason,
		BlockedNextAction: blockedNext,
	}
	evidencePtrs(ev, "evidence_link", &insert.EvidenceLink)
	evidencePtrs(ev, "evidence_ref_id", &insert.EvidenceRefID)
	evidencePtrs(ev, "evidence_digest", &insert.EvidenceDigest)
	row, err := s.store.InsertTask(ctx, insert)
	if err != nil {
		return postgrest.TaskRow{}, wrapStore("create task", err)
	}
	if err := s.appendAudit(ctx, EventTaskCreated, map[string]any{
		"task_id": row.ID,
		"state":   row.State,
	}); err != nil {
		return postgrest.TaskRow{}, err
	}
	return row, nil
}

// GetTask reads one task by id in the bound workspace.
func (s *Service) GetTask(ctx context.Context, id int64) (postgrest.TaskRow, error) {
	if id <= 0 {
		return postgrest.TaskRow{}, invalidf("task id must be positive")
	}
	row, err := s.store.GetTask(ctx, s.ws, id)
	if err != nil {
		return postgrest.TaskRow{}, wrapStore("get task", err)
	}
	return row, nil
}

// ListTasks reads tasks with optional state/assignee/plan filters.
func (s *Service) ListTasks(ctx context.Context, f TaskFilter) ([]postgrest.TaskRow, error) {
	if f.State != "" && !validTaskState(strings.TrimSpace(f.State)) {
		return nil, invalidf("state filter is not a known task state")
	}
	if f.AssigneeAgentID != "" {
		v, err := validID("assignee_agent_id", f.AssigneeAgentID)
		if err != nil {
			return nil, err
		}
		f.AssigneeAgentID = v
	}
	if err := validPlanID(f.PlanID); err != nil {
		return nil, err
	}
	rows, err := s.store.ListTasks(ctx, s.ws, postgrest.TaskFilter{
		State:           strings.TrimSpace(f.State),
		AssigneeAgentID: f.AssigneeAgentID,
		PlanID:          f.PlanID,
		Limit:           f.Limit,
	})
	if err != nil {
		return nil, wrapStore("list tasks", err)
	}
	if rows == nil {
		rows = []postgrest.TaskRow{}
	}
	return rows, nil
}

// UpdateTask validates a patch against the stored row and applies
// it in one write. The transition table, blocked rule, and evidence
// boundary are enforced before the write; the write itself is
// guarded by the state read during validation, so a concurrent
// transition surfaces as ErrConflict rather than a lost update. A
// done task is frozen. A patch that changes nothing returns the
// stored row without writing or auditing.
func (s *Service) UpdateTask(ctx context.Context, id int64, in UpdateTaskInput) (postgrest.TaskRow, error) {
	if id <= 0 {
		return postgrest.TaskRow{}, invalidf("task id must be positive")
	}
	if err := s.checkWorkspace(in.WorkspaceID); err != nil {
		return postgrest.TaskRow{}, err
	}
	// Validate every provided value before reading or writing, so a
	// malformed patch issues no store call at all.
	var title *string
	if in.Title != nil {
		v, err := validText("title", *in.Title, MaxTitleLength, false)
		if err != nil {
			return postgrest.TaskRow{}, err
		}
		if v == "" {
			return postgrest.TaskRow{}, invalidf("title must not be empty")
		}
		title = &v
	}
	if err := validPlanID(in.PlanID); err != nil {
		return postgrest.TaskRow{}, err
	}
	assigneeSet := false
	var assignee *string
	if in.AssigneeAgentID != nil {
		assigneeSet = true
		if strings.TrimSpace(*in.AssigneeAgentID) != "" {
			v, err := validID("assignee_agent_id", *in.AssigneeAgentID)
			if err != nil {
				return postgrest.TaskRow{}, err
			}
			assignee = &v
		}
	}
	ev, err := validatedEvidence(in.EvidenceLink, in.EvidenceRefID, in.EvidenceDigest, true)
	if err != nil {
		return postgrest.TaskRow{}, err
	}
	var blockedReasonIn, blockedNextIn *string
	if in.BlockedReason != nil {
		v, err := validText("blocked_reason", *in.BlockedReason, MaxBlockedFieldLength, true)
		if err != nil {
			return postgrest.TaskRow{}, err
		}
		blockedReasonIn = &v
	}
	if in.BlockedNextAction != nil {
		v, err := validText("blocked_next_action", *in.BlockedNextAction, MaxBlockedFieldLength, true)
		if err != nil {
			return postgrest.TaskRow{}, err
		}
		blockedNextIn = &v
	}
	targetStateSet := false
	targetState := ""
	if in.State != nil {
		targetState = strings.TrimSpace(*in.State)
		if !validTaskState(targetState) {
			return postgrest.TaskRow{}, invalidf("state is not a known task state")
		}
		targetStateSet = true
	}

	current, err := s.store.GetTask(ctx, s.ws, id)
	if err != nil {
		return postgrest.TaskRow{}, wrapStore("get task", err)
	}
	if current.State == TaskStateDone {
		return postgrest.TaskRow{}, fmt.Errorf("proxy: task %d is done and cannot be changed: %w", id, ErrInvalidTransition)
	}
	resulting := current.State
	if targetStateSet {
		resulting = targetState
	}
	stateChanged := resulting != current.State
	if stateChanged && !CanTransition(current.State, resulting) {
		return postgrest.TaskRow{}, fmt.Errorf("proxy: transition %s -> %s is not allowed: %w", current.State, resulting, ErrInvalidTransition)
	}

	fields := map[string]any{}
	if title != nil {
		fields["title"] = *title
	}
	if in.PlanID != nil {
		fields["plan_id"] = *in.PlanID
	}
	if assigneeSet {
		if assignee == nil {
			fields["assignee_agent_id"] = nil
		} else {
			fields["assignee_agent_id"] = *assignee
		}
	}
	for k, v := range ev {
		fields[k] = v
	}
	if stateChanged {
		fields["state"] = resulting
	}

	if resulting == TaskStateBlocked {
		reason := strPtrValue(blockedReasonIn)
		if blockedReasonIn == nil {
			reason = strPtrValue(current.BlockedReason)
		}
		next := strPtrValue(blockedNextIn)
		if blockedNextIn == nil {
			next = strPtrValue(current.BlockedNextAction)
		}
		if stateChanged {
			// Entering blocked requires values supplied explicitly
			// in this call.
			if blockedReasonIn == nil || blockedNextIn == nil || reason == "" || next == "" {
				return postgrest.TaskRow{}, invalidf("blocked requires explicit blocked_reason and blocked_next_action")
			}
		} else if reason == "" || next == "" {
			return postgrest.TaskRow{}, invalidf("blocked requires explicit blocked_reason and blocked_next_action")
		}
		fields["blocked_reason"] = reason
		fields["blocked_next_action"] = next
	} else {
		if (blockedReasonIn != nil && *blockedReasonIn != "") || (blockedNextIn != nil && *blockedNextIn != "") {
			return postgrest.TaskRow{}, invalidf("blocked_reason/blocked_next_action are only valid when state is blocked")
		}
		if current.State == TaskStateBlocked {
			// Leaving blocked clears the explicit block context in
			// the same patch, so a later re-block needs fresh values.
			fields["blocked_reason"] = nil
			fields["blocked_next_action"] = nil
		}
	}

	if len(fields) == 0 {
		return current, nil
	}
	row, err := s.store.PatchTask(ctx, s.ws, id, current.State, fields)
	if err != nil {
		if errors.Is(err, postgrest.ErrNotFound) {
			// Zero rows: either the task vanished or its state moved
			// under us. One re-read distinguishes them.
			if _, gerr := s.store.GetTask(ctx, s.ws, id); gerr == nil {
				return postgrest.TaskRow{}, fmt.Errorf("proxy: task %d changed concurrently: %w", id, ErrConflict)
			} else if errors.Is(gerr, postgrest.ErrNotFound) {
				return postgrest.TaskRow{}, wrapStore("update task", err)
			} else {
				return postgrest.TaskRow{}, wrapStore("update task", gerr)
			}
		}
		return postgrest.TaskRow{}, wrapStore("update task", err)
	}
	kind := EventTaskUpdated
	if stateChanged {
		kind = EventTaskTransitioned
	}
	if err := s.appendAudit(ctx, kind, map[string]any{
		"task_id":    id,
		"from_state": current.State,
		"to_state":   row.State,
	}); err != nil {
		return postgrest.TaskRow{}, err
	}
	return row, nil
}

// AddDependency adds an edge "task depends on dependsOn". Self-edges
// and duplicates are rejected daemon-side; cycles are walked over
// the workspace edges daemon-side before the write (the database
// cycle trigger remains the backstop). Both tasks must exist.
func (s *Service) AddDependency(ctx context.Context, taskID int64, in AddDependencyInput) (postgrest.DependencyRow, error) {
	if taskID <= 0 || in.DependsOnTaskID <= 0 {
		return postgrest.DependencyRow{}, invalidf("task ids must be positive")
	}
	if err := s.checkWorkspace(in.WorkspaceID); err != nil {
		return postgrest.DependencyRow{}, err
	}
	if taskID == in.DependsOnTaskID {
		return postgrest.DependencyRow{}, invalidf("a task cannot depend on itself")
	}
	if _, err := s.store.GetTask(ctx, s.ws, taskID); err != nil {
		return postgrest.DependencyRow{}, wrapStore("get task", err)
	}
	if _, err := s.store.GetTask(ctx, s.ws, in.DependsOnTaskID); err != nil {
		return postgrest.DependencyRow{}, wrapStore("get task", err)
	}
	edges, err := s.store.ListDependencies(ctx, s.ws)
	if err != nil {
		return postgrest.DependencyRow{}, wrapStore("list dependencies", err)
	}
	adjacency := map[int64][]int64{}
	for _, e := range edges {
		if e.TaskID == taskID && e.DependsOnTaskID == in.DependsOnTaskID {
			return postgrest.DependencyRow{}, fmt.Errorf("proxy: dependency already exists: %w", ErrConflict)
		}
		adjacency[e.TaskID] = append(adjacency[e.TaskID], e.DependsOnTaskID)
	}
	if reaches(adjacency, in.DependsOnTaskID, taskID) {
		return postgrest.DependencyRow{}, fmt.Errorf("proxy: dependency would create a cycle: %w", ErrConflict)
	}
	row, err := s.store.InsertDependency(ctx, s.ws, taskID, in.DependsOnTaskID)
	if err != nil {
		return postgrest.DependencyRow{}, wrapStore("add dependency", err)
	}
	if err := s.appendAudit(ctx, EventDependencyAdded, map[string]any{
		"task_id":            taskID,
		"depends_on_task_id": in.DependsOnTaskID,
	}); err != nil {
		return postgrest.DependencyRow{}, err
	}
	return row, nil
}

// ListDependencies returns the edges of one task (the task must exist).
func (s *Service) ListDependencies(ctx context.Context, taskID int64) ([]postgrest.DependencyRow, error) {
	if taskID <= 0 {
		return nil, invalidf("task id must be positive")
	}
	if _, err := s.store.GetTask(ctx, s.ws, taskID); err != nil {
		return nil, wrapStore("get task", err)
	}
	edges, err := s.store.ListDependencies(ctx, s.ws)
	if err != nil {
		return nil, wrapStore("list dependencies", err)
	}
	out := []postgrest.DependencyRow{}
	for _, e := range edges {
		if e.TaskID == taskID {
			out = append(out, e)
		}
	}
	return out, nil
}

// reaches reports whether target is reachable from start by
// following depends-on edges.
func reaches(adjacency map[int64][]int64, start, target int64) bool {
	seen := map[int64]bool{}
	stack := []int64{start}
	for len(stack) > 0 {
		n := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if n == target {
			return true
		}
		if seen[n] {
			continue
		}
		seen[n] = true
		stack = append(stack, adjacency[n]...)
	}
	return false
}

// --- Minimal workspace/plan/inbox reads ---

// GetWorkspace reads the bound workspace registry row.
func (s *Service) GetWorkspace(ctx context.Context) (postgrest.WorkspaceRow, error) {
	row, err := s.store.GetWorkspace(ctx, s.ws)
	if err != nil {
		return postgrest.WorkspaceRow{}, wrapStore("get workspace", err)
	}
	return row, nil
}

// ListPlans reads plans in the bound workspace.
func (s *Service) ListPlans(ctx context.Context, status string, limit int) ([]postgrest.PlanRow, error) {
	status = strings.TrimSpace(status)
	if status != "" && status != "active" && status != "archived" {
		return nil, invalidf("status filter must be active or archived")
	}
	rows, err := s.store.ListPlans(ctx, s.ws, postgrest.PlanFilter{Status: status, Limit: limit})
	if err != nil {
		return nil, wrapStore("list plans", err)
	}
	if rows == nil {
		rows = []postgrest.PlanRow{}
	}
	return rows, nil
}

// GetPlan reads one plan by id.
func (s *Service) GetPlan(ctx context.Context, id int64) (postgrest.PlanRow, error) {
	if id <= 0 {
		return postgrest.PlanRow{}, invalidf("plan id must be positive")
	}
	row, err := s.store.GetPlan(ctx, s.ws, id)
	if err != nil {
		return postgrest.PlanRow{}, wrapStore("get plan", err)
	}
	return row, nil
}

// ListInbox reads inbox rows in the bound workspace. Delivery and
// ack state transitions remain owned by the delivery path; this is
// a read only.
func (s *Service) ListInbox(ctx context.Context, status string, limit int) ([]postgrest.InboxRow, error) {
	status = strings.TrimSpace(status)
	switch status {
	case "", "pending", "delivered", "acked":
	default:
		return nil, invalidf("status filter must be pending, delivered, or acked")
	}
	rows, err := s.store.ListInbox(ctx, s.ws, postgrest.InboxFilter{Status: status, Limit: limit})
	if err != nil {
		return nil, wrapStore("list inbox", err)
	}
	if rows == nil {
		rows = []postgrest.InboxRow{}
	}
	return rows, nil
}

// GetInbox reads one inbox row by id.
func (s *Service) GetInbox(ctx context.Context, id int64) (postgrest.InboxRow, error) {
	if id <= 0 {
		return postgrest.InboxRow{}, invalidf("inbox id must be positive")
	}
	row, err := s.store.GetInbox(ctx, s.ws, id)
	if err != nil {
		return postgrest.InboxRow{}, wrapStore("get inbox", err)
	}
	return row, nil
}

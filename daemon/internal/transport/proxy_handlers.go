// Domain proxy endpoints: thin HTTP adapters over the proxy
// service. All routes sit behind the same loopback token auth as
// the rest of this transport (see Handler). Request bodies decode
// with unknown fields rejected, so body-shaped evidence fields
// (anything beyond the three reference fields) fail here with 400
// before the service — and therefore before any store write — is
// reached. Upstream failures answer a generic 502; the underlying
// error (already redacted by the store client) is logged only.
package transport

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"togethercode/daemon/internal/postgrest"
	"togethercode/daemon/internal/proxy"
)

type registerAgentRequest struct {
	AgentID     string `json:"agent_id,omitempty"`
	SessionID   string `json:"session_id"`
	Role        string `json:"role"`
	WorkspaceID string `json:"workspace_id,omitempty"`
}

type heartbeatAgentRequest struct {
	AgentID     string `json:"agent_id,omitempty"`
	SessionID   string `json:"session_id,omitempty"`
	WorkspaceID string `json:"workspace_id,omitempty"`
}

type shutdownAgentRequest struct {
	AgentID     string `json:"agent_id,omitempty"`
	SessionID   string `json:"session_id,omitempty"`
	Status      string `json:"status,omitempty"`
	WorkspaceID string `json:"workspace_id,omitempty"`
}

type createTaskRequest struct {
	Title             string  `json:"title"`
	State             string  `json:"state,omitempty"`
	PlanID            *int64  `json:"plan_id,omitempty"`
	AssigneeAgentID   *string `json:"assignee_agent_id,omitempty"`
	BlockedReason     *string `json:"blocked_reason,omitempty"`
	BlockedNextAction *string `json:"blocked_next_action,omitempty"`
	EvidenceLink      *string `json:"evidence_link,omitempty"`
	EvidenceRefID     *string `json:"evidence_ref_id,omitempty"`
	EvidenceDigest    *string `json:"evidence_digest,omitempty"`
	WorkspaceID       string  `json:"workspace_id,omitempty"`
}

type updateTaskRequest struct {
	Title             *string `json:"title,omitempty"`
	State             *string `json:"state,omitempty"`
	PlanID            *int64  `json:"plan_id,omitempty"`
	AssigneeAgentID   *string `json:"assignee_agent_id,omitempty"`
	BlockedReason     *string `json:"blocked_reason,omitempty"`
	BlockedNextAction *string `json:"blocked_next_action,omitempty"`
	EvidenceLink      *string `json:"evidence_link,omitempty"`
	EvidenceRefID     *string `json:"evidence_ref_id,omitempty"`
	EvidenceDigest    *string `json:"evidence_digest,omitempty"`
	WorkspaceID       string  `json:"workspace_id,omitempty"`
}

type addDependencyRequest struct {
	DependsOnTaskID int64  `json:"depends_on_task_id"`
	WorkspaceID     string `json:"workspace_id,omitempty"`
}

func (s *Server) writeProxyError(w http.ResponseWriter, r *http.Request, op string, err error) {
	switch {
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		// Client gone or deadline hit; nothing useful to write.
		return
	case errors.Is(err, proxy.ErrInvalidTransition), errors.Is(err, proxy.ErrConflict):
		writeError(w, http.StatusConflict, err.Error())
	case errors.Is(err, proxy.ErrInvalid):
		writeError(w, http.StatusBadRequest, err.Error())
	case errors.Is(err, proxy.ErrNotFound), errors.Is(err, postgrest.ErrNotFound):
		writeError(w, http.StatusNotFound, "not found")
	default:
		s.logger.Warn("proxy operation failed", "op", op, "error", err.Error())
		writeError(w, http.StatusBadGateway, "upstream request failed")
	}
}

func (s *Server) handleProxyRegisterAgent(w http.ResponseWriter, r *http.Request) {
	var req registerAgentRequest
	if !s.decodeBody(w, r, &req) {
		return
	}
	row, err := s.proxySvc.RegisterAgent(r.Context(), proxy.RegisterAgentInput{
		WorkspaceID: req.WorkspaceID,
		AgentID:     req.AgentID,
		SessionID:   req.SessionID,
		Role:        req.Role,
	})
	if err != nil {
		s.writeProxyError(w, r, "register agent", err)
		return
	}
	if row.SessionID != nil && strings.TrimSpace(*row.SessionID) != "" {
		// Keep local delivery eligibility in step with the stored
		// identity: exactly one main session receives messages.
		_ = s.sessions.Register(*row.SessionID, row.Role)
	}
	writeJSON(w, http.StatusOK, row)
}

func (s *Server) handleProxyHeartbeatAgent(w http.ResponseWriter, r *http.Request) {
	var req heartbeatAgentRequest
	if !s.decodeBody(w, r, &req) {
		return
	}
	row, err := s.proxySvc.HeartbeatAgent(r.Context(), proxy.HeartbeatAgentInput{
		WorkspaceID: req.WorkspaceID,
		AgentID:     req.AgentID,
		SessionID:   req.SessionID,
	})
	if err != nil {
		s.writeProxyError(w, r, "heartbeat agent", err)
		return
	}
	writeJSON(w, http.StatusOK, row)
}

func (s *Server) handleProxyShutdownAgent(w http.ResponseWriter, r *http.Request) {
	var req shutdownAgentRequest
	if !s.decodeBody(w, r, &req) {
		return
	}
	row, err := s.proxySvc.ShutdownAgent(r.Context(), proxy.ShutdownAgentInput{
		WorkspaceID: req.WorkspaceID,
		AgentID:     req.AgentID,
		SessionID:   req.SessionID,
		Status:      req.Status,
	})
	if err != nil {
		s.writeProxyError(w, r, "shutdown agent", err)
		return
	}
	if sessionID := strings.TrimSpace(req.SessionID); sessionID != "" {
		s.sessions.Unregister(sessionID)
	}
	writeJSON(w, http.StatusOK, row)
}

func (s *Server) handleProxyCreateTask(w http.ResponseWriter, r *http.Request) {
	var req createTaskRequest
	if !s.decodeBody(w, r, &req) {
		return
	}
	row, err := s.proxySvc.CreateTask(r.Context(), proxy.CreateTaskInput{
		WorkspaceID:       req.WorkspaceID,
		Title:             req.Title,
		State:             req.State,
		PlanID:            req.PlanID,
		AssigneeAgentID:   req.AssigneeAgentID,
		BlockedReason:     req.BlockedReason,
		BlockedNextAction: req.BlockedNextAction,
		EvidenceLink:      req.EvidenceLink,
		EvidenceRefID:     req.EvidenceRefID,
		EvidenceDigest:    req.EvidenceDigest,
	})
	if err != nil {
		s.writeProxyError(w, r, "create task", err)
		return
	}
	writeJSON(w, http.StatusCreated, row)
}

func (s *Server) handleProxyGetTask(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r, "taskID")
	if !ok {
		return
	}
	row, err := s.proxySvc.GetTask(r.Context(), id)
	if err != nil {
		s.writeProxyError(w, r, "get task", err)
		return
	}
	writeJSON(w, http.StatusOK, row)
}

func (s *Server) handleProxyListTasks(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	limit, ok := queryLimit(w, r)
	if !ok {
		return
	}
	var planID *int64
	if raw := q.Get("plan_id"); raw != "" {
		v, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || v <= 0 {
			writeError(w, http.StatusBadRequest, "invalid plan_id")
			return
		}
		planID = &v
	}
	rows, err := s.proxySvc.ListTasks(r.Context(), proxy.TaskFilter{
		State:           q.Get("state"),
		AssigneeAgentID: q.Get("assignee_agent_id"),
		PlanID:          planID,
		Limit:           limit,
	})
	if err != nil {
		s.writeProxyError(w, r, "list tasks", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"tasks": rows})
}

func (s *Server) handleProxyUpdateTask(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r, "taskID")
	if !ok {
		return
	}
	var req updateTaskRequest
	if !s.decodeBody(w, r, &req) {
		return
	}
	row, err := s.proxySvc.UpdateTask(r.Context(), id, proxy.UpdateTaskInput{
		WorkspaceID:       req.WorkspaceID,
		Title:             req.Title,
		State:             req.State,
		PlanID:            req.PlanID,
		AssigneeAgentID:   req.AssigneeAgentID,
		BlockedReason:     req.BlockedReason,
		BlockedNextAction: req.BlockedNextAction,
		EvidenceLink:      req.EvidenceLink,
		EvidenceRefID:     req.EvidenceRefID,
		EvidenceDigest:    req.EvidenceDigest,
	})
	if err != nil {
		s.writeProxyError(w, r, "update task", err)
		return
	}
	writeJSON(w, http.StatusOK, row)
}

func (s *Server) handleProxyAddDependency(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r, "taskID")
	if !ok {
		return
	}
	var req addDependencyRequest
	if !s.decodeBody(w, r, &req) {
		return
	}
	row, err := s.proxySvc.AddDependency(r.Context(), id, proxy.AddDependencyInput{
		WorkspaceID:     req.WorkspaceID,
		DependsOnTaskID: req.DependsOnTaskID,
	})
	if err != nil {
		s.writeProxyError(w, r, "add dependency", err)
		return
	}
	writeJSON(w, http.StatusCreated, row)
}

func (s *Server) handleProxyListDependencies(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r, "taskID")
	if !ok {
		return
	}
	rows, err := s.proxySvc.ListDependencies(r.Context(), id)
	if err != nil {
		s.writeProxyError(w, r, "list dependencies", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"dependencies": rows})
}

func (s *Server) handleProxyGetWorkspace(w http.ResponseWriter, r *http.Request) {
	row, err := s.proxySvc.GetWorkspace(r.Context())
	if err != nil {
		s.writeProxyError(w, r, "get workspace", err)
		return
	}
	writeJSON(w, http.StatusOK, row)
}

func (s *Server) handleProxyListPlans(w http.ResponseWriter, r *http.Request) {
	limit, ok := queryLimit(w, r)
	if !ok {
		return
	}
	rows, err := s.proxySvc.ListPlans(r.Context(), r.URL.Query().Get("status"), limit)
	if err != nil {
		s.writeProxyError(w, r, "list plans", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"plans": rows})
}

func (s *Server) handleProxyGetPlan(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r, "planID")
	if !ok {
		return
	}
	row, err := s.proxySvc.GetPlan(r.Context(), id)
	if err != nil {
		s.writeProxyError(w, r, "get plan", err)
		return
	}
	writeJSON(w, http.StatusOK, row)
}

func (s *Server) handleProxyListInbox(w http.ResponseWriter, r *http.Request) {
	limit, ok := queryLimit(w, r)
	if !ok {
		return
	}
	rows, err := s.proxySvc.ListInbox(r.Context(), r.URL.Query().Get("status"), limit)
	if err != nil {
		s.writeProxyError(w, r, "list inbox", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"inbox": rows})
}

func (s *Server) handleProxyGetInbox(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r, "inboxID")
	if !ok {
		return
	}
	row, err := s.proxySvc.GetInbox(r.Context(), id)
	if err != nil {
		s.writeProxyError(w, r, "get inbox", err)
		return
	}
	writeJSON(w, http.StatusOK, row)
}

func pathID(w http.ResponseWriter, r *http.Request, name string) (int64, bool) {
	id, err := strconv.ParseInt(r.PathValue(name), 10, 64)
	if err != nil || id <= 0 {
		writeError(w, http.StatusBadRequest, "invalid id")
		return 0, false
	}
	return id, true
}

func queryLimit(w http.ResponseWriter, r *http.Request) (int, bool) {
	raw := r.URL.Query().Get("limit")
	if raw == "" {
		return 0, true
	}
	v, err := strconv.Atoi(raw)
	if err != nil || v < 0 {
		writeError(w, http.StatusBadRequest, "invalid limit")
		return 0, false
	}
	return v, true
}

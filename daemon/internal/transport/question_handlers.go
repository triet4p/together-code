// Question endpoints: create and read are thin adapters over the
// proxy service. The wait endpoint is a held request: it occupies
// its HTTP handler until the question is answered, the wait
// deadline (per-question timeout_at or the request's own
// timeout_ms) elapses, the client disconnects, or the server
// shuts down. This hold is deliberately longer than the ~25s
// transport long-poll: the question timeout is domain-level, the
// long-poll hold is transport-level, and the two never interact.
//
// Response contract for POST /questions/{id}/wait (200):
//
//	{"question_id": N, "status": "answered",  "answer": "…", "question": {row}}
//	{"question_id": N, "status": "timed_out", "question": {row}}   // no answer key
//	{"question_id": N, "status": "pending"}                        // server shutdown only
//
// A client abort writes nothing (the client is gone) and never
// modifies the question row. Errors follow the shared proxy
// mapping: 400 validation, 404 unknown question, 502 upstream.
package transport

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	"togethercode/daemon/internal/postgrest"
	"togethercode/daemon/internal/proxy"
)

type createQuestionRequest struct {
	Prompt        string  `json:"prompt"`
	AskingAgentID *string `json:"asking_agent_id,omitempty"`
	SessionID     *string `json:"session_id,omitempty"`
	TimeoutMS     *int64  `json:"timeout_ms,omitempty"`
	WorkspaceID   string  `json:"workspace_id,omitempty"`
}

type waitQuestionRequest struct {
	TimeoutMS   *int64 `json:"timeout_ms,omitempty"`
	WorkspaceID string `json:"workspace_id,omitempty"`
}

// waitQuestionResponse omits answer unless the wait resolved
// answered, and omits question only on the shutdown-pending
// response (no fresh row is read while shutting down).
type waitQuestionResponse struct {
	QuestionID int64         `json:"question_id"`
	Status     string        `json:"status"`
	Answer     *string       `json:"answer,omitempty"`
	Question   *questionView `json:"question,omitempty"`
}

// questionView is the wait response's row shape. Its answer field
// is present only on an answered resolution, so a timeout response
// contains no answer key anywhere.
type questionView struct {
	ID            int64      `json:"id"`
	WorkspaceID   string     `json:"workspace_id"`
	AskingAgentID *string    `json:"asking_agent_id"`
	SessionID     *string    `json:"session_id"`
	Prompt        string     `json:"prompt"`
	Status        string     `json:"status"`
	Answer        *string    `json:"answer,omitempty"`
	TimeoutAt     *time.Time `json:"timeout_at"`
	AnsweredAt    *time.Time `json:"answered_at"`
	CreatedAt     time.Time  `json:"created_at"`
	UpdatedAt     time.Time  `json:"updated_at"`
}

func questionViewOf(row postgrest.QuestionRow, includeAnswer bool) *questionView {
	v := &questionView{
		ID: row.ID, WorkspaceID: row.WorkspaceID,
		AskingAgentID: row.AskingAgentID, SessionID: row.SessionID,
		Prompt: row.Prompt, Status: row.Status,
		TimeoutAt: row.TimeoutAt, AnsweredAt: row.AnsweredAt,
		CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt,
	}
	if includeAnswer {
		v.Answer = row.Answer
	}
	return v
}

func (s *Server) handleProxyCreateQuestion(w http.ResponseWriter, r *http.Request) {
	var req createQuestionRequest
	if !s.decodeBody(w, r, &req) {
		return
	}
	row, err := s.proxySvc.CreateQuestion(r.Context(), proxy.CreateQuestionInput{
		WorkspaceID:   req.WorkspaceID,
		AskingAgentID: req.AskingAgentID,
		SessionID:     req.SessionID,
		Prompt:        req.Prompt,
		TimeoutMS:     req.TimeoutMS,
	})
	if err != nil {
		s.writeProxyError(w, r, "create question", err)
		return
	}
	writeJSON(w, http.StatusCreated, row)
}

func (s *Server) handleProxyGetQuestion(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r, "questionID")
	if !ok {
		return
	}
	row, err := s.proxySvc.GetQuestion(r.Context(), id)
	if err != nil {
		s.writeProxyError(w, r, "get question", err)
		return
	}
	writeJSON(w, http.StatusOK, row)
}

func (s *Server) handleProxyWaitQuestion(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r, "questionID")
	if !ok {
		return
	}
	var req waitQuestionRequest
	if !s.decodeWaitBody(w, r, &req) {
		return
	}

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	type waitResult struct {
		out proxy.WaitQuestionResult
		err error
	}
	done := make(chan waitResult, 1)
	go func() {
		out, err := s.proxySvc.WaitQuestion(ctx, id, proxy.WaitQuestionInput{
			WorkspaceID: req.WorkspaceID,
			TimeoutMS:   req.TimeoutMS,
		})
		done <- waitResult{out: out, err: err}
	}()

	select {
	case <-r.Context().Done():
		// Client aborted: cancel releases the service wait; the
		// buffered channel lets the goroutine exit without a
		// receiver. Nothing is written and the row is untouched.
		return
	case <-s.ctx.Done():
		cancel()
		<-done
		writeJSON(w, http.StatusOK, waitQuestionResponse{
			QuestionID: id,
			Status:     proxy.QuestionStatusPending,
		})
	case res := <-done:
		if res.err != nil {
			if errors.Is(res.err, context.Canceled) || errors.Is(res.err, context.DeadlineExceeded) {
				return
			}
			s.writeProxyError(w, r, "wait question", res.err)
			return
		}
		answered := res.out.Status == proxy.QuestionStatusAnswered
		resp := waitQuestionResponse{
			QuestionID: id,
			Status:     res.out.Status,
			Question:   questionViewOf(res.out.Question, answered),
		}
		if answered {
			resp.Answer = res.out.Question.Answer
		}
		writeJSON(w, http.StatusOK, resp)
	}
}

// decodeWaitBody decodes an optional wait body: an absent or empty
// body means no per-request timeout. Unknown fields still fail.
func (s *Server) decodeWaitBody(w http.ResponseWriter, r *http.Request, dst any) bool {
	if r.Body == nil || r.ContentLength == 0 {
		return true
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxRequestBody))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		if errors.Is(err, io.EOF) {
			return true
		}
		writeError(w, http.StatusBadRequest, "invalid request body")
		return false
	}
	return true
}

package transport

import (
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"togethercode/daemon/internal/delivery"
)

// Envelope is the shared event shape carried to the extension:
// {seq, event_id, kind, payload} and nothing else.
type Envelope struct {
	Seq     uint64          `json:"seq"`
	EventID string          `json:"event_id"`
	Kind    string          `json:"kind"`
	Payload json.RawMessage `json:"payload"`
}

func envelopeFromItem(item delivery.Item) Envelope {
	payload := item.Payload
	if len(payload) == 0 {
		payload = json.RawMessage("{}")
	}
	return Envelope{
		Seq:     item.Seq,
		EventID: item.EventID,
		Kind:    item.Kind,
		Payload: payload,
	}
}

type registerRequest struct {
	SessionID string `json:"session_id"`
	Role      string `json:"role"`
}

type unregisterRequest struct {
	SessionID string `json:"session_id"`
}

type pollRequest struct {
	SessionID string `json:"session_id"`
	// TimeoutMS optionally shortens the hold for this request. Zero
	// (or absent) uses the server poll timeout; values above it are
	// capped at the server timeout.
	TimeoutMS *int64 `json:"timeout_ms,omitempty"`
}

type pollResponse struct {
	Messages []Envelope `json:"messages"`
	TimedOut bool       `json:"timed_out"`
}

type ackRequest struct {
	EventID string `json:"event_id"`
}

type ackResponse struct {
	EventID string `json:"event_id"`
	Seq     uint64 `json:"seq"`
	State   string `json:"state"`
}

func (s *Server) decodeBody(w http.ResponseWriter, r *http.Request, dst any) bool {
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxRequestBody))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return false
	}
	return true
}

func (s *Server) handleRegister(w http.ResponseWriter, r *http.Request) {
	var req registerRequest
	if !s.decodeBody(w, r, &req) {
		return
	}
	if err := s.sessions.Register(req.SessionID, req.Role); err != nil {
		writeError(w, http.StatusBadRequest, "invalid session registration")
		return
	}
	role, _ := s.sessions.Role(req.SessionID)
	writeJSON(w, http.StatusOK, map[string]any{
		"session_id": req.SessionID,
		"role":       role,
		"registered": true,
	})
}

func (s *Server) handleUnregister(w http.ResponseWriter, r *http.Request) {
	var req unregisterRequest
	if !s.decodeBody(w, r, &req) {
		return
	}
	if err := validateSessionPresent(req.SessionID); err != nil {
		writeError(w, http.StatusBadRequest, "invalid session")
		return
	}
	s.sessions.Unregister(req.SessionID)
	writeJSON(w, http.StatusOK, map[string]any{
		"session_id": req.SessionID,
		"registered": false,
	})
}

func validateSessionPresent(sessionID string) error {
	_, err := validSessionID(sessionID)
	return err
}

// handlePoll holds the request up to the poll timeout waiting for due
// queue messages. Only the registered main session receives content;
// subagent and unknown sessions wait out the same hold and answer
// empty, so neither timing nor body distinguishes them. Client
// disconnect (request context) and server shutdown release the wait
// immediately.
func (s *Server) handlePoll(w http.ResponseWriter, r *http.Request) {
	var req pollRequest
	if !s.decodeBody(w, r, &req) {
		return
	}
	if err := validateSessionPresent(req.SessionID); err != nil {
		writeError(w, http.StatusBadRequest, "invalid session")
		return
	}
	hold, ok := s.pollHold(w, req)
	if !ok {
		return
	}
	timer := time.NewTimer(hold)
	defer timer.Stop()

	if !s.sessions.IsMain(req.SessionID) {
		select {
		case <-timer.C:
			writeJSON(w, http.StatusOK, pollResponse{Messages: []Envelope{}, TimedOut: true})
		case <-r.Context().Done():
			// Client gone; nothing to write.
		case <-s.ctx.Done():
			writeJSON(w, http.StatusOK, pollResponse{Messages: []Envelope{}, TimedOut: true})
		}
		return
	}
	s.pollMain(w, r, req.SessionID, timer)
}

func (s *Server) pollHold(w http.ResponseWriter, req pollRequest) (time.Duration, bool) {
	hold := s.pollTimeout
	if req.TimeoutMS != nil {
		if *req.TimeoutMS < 0 {
			writeError(w, http.StatusBadRequest, "invalid timeout_ms")
			return 0, false
		}
		if *req.TimeoutMS > 0 {
			if d := time.Duration(*req.TimeoutMS) * time.Millisecond; d < hold {
				hold = d
			}
		}
	}
	return hold, true
}

func (s *Server) pollMain(w http.ResponseWriter, r *http.Request, sessionID string, timer *time.Timer) {
	ticker := time.NewTicker(pollTick)
	defer ticker.Stop()
	for {
		// Recheck main eligibility immediately before draining: a
		// session superseded mid-hold (a newer main registered) must
		// receive nothing further, and the queued items must stay
		// for the current main. The answer is the same empty
		// timed_out shape as hold expiry, so supersession stays
		// indistinguishable from an ordinary empty wait.
		if !s.sessions.IsMain(sessionID) {
			writeJSON(w, http.StatusOK, pollResponse{Messages: []Envelope{}, TimedOut: true})
			return
		}
		if msgs := s.drainDue(); len(msgs) > 0 {
			writeJSON(w, http.StatusOK, pollResponse{Messages: msgs, TimedOut: false})
			return
		}
		select {
		case <-timer.C:
			writeJSON(w, http.StatusOK, pollResponse{Messages: []Envelope{}, TimedOut: true})
			return
		case <-ticker.C:
		case <-r.Context().Done():
			return
		case <-s.ctx.Done():
			writeJSON(w, http.StatusOK, pollResponse{Messages: []Envelope{}, TimedOut: true})
			return
		}
	}
}

// drainDue hands out every currently due queue item in seq order.
// Queue.Next marks each delivered atomically, so concurrent polls
// never receive the same item; delivered-but-unacked items redeliver
// later through the queue's own retry expiry (at-least-once).
func (s *Server) drainDue() []Envelope {
	var msgs []Envelope
	for {
		item, ok := s.queue.Next()
		if !ok {
			break
		}
		msgs = append(msgs, envelopeFromItem(item))
	}
	return msgs
}

// handleAck acks by event_id: the ack is persisted first when a
// persister is configured, and the queue transitions only after that
// succeeds — a persistence failure answers 502 with the queue state
// untouched so the client can retry. Acking an already-acked item is
// idempotent and does not re-persist.
func (s *Server) handleAck(w http.ResponseWriter, r *http.Request) {
	var req ackRequest
	if !s.decodeBody(w, r, &req) {
		return
	}
	eventID := req.EventID
	item, found := s.queue.Get(eventID)
	if !found {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	if item.State != delivery.StateAcked && s.persister != nil {
		if err := s.persister.PersistAck(r.Context(), item); err != nil {
			s.logger.Warn("transport ack persistence failed", "event_id", item.EventID, "error", err.Error())
			writeError(w, http.StatusBadGateway, "ack persistence failed")
			return
		}
	}
	acked, err := s.queue.Ack(eventID)
	if errors.Is(err, delivery.ErrNotFound) {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	if err != nil {
		s.logger.Warn("transport ack failed", "event_id", item.EventID, "error", err.Error())
		writeError(w, http.StatusInternalServerError, "ack failed")
		return
	}
	writeJSON(w, http.StatusOK, ackResponse{
		EventID: acked.EventID,
		Seq:     acked.Seq,
		State:   acked.State,
	})
}

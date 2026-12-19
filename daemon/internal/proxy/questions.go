// Question lifecycle and the blocking wait behind the ask tool.
//
// Create validates daemon-side before any write, inserts one
// pending questions row through PostgREST, then appends one audit
// event (ids only — never prompt or answer text). The blocking
// wait holds the calling request inside this process: the asking
// agent's extension makes one held HTTP request and the daemon —
// not the model — occupies the wait, so waiting costs no tokens.
//
// Wait ordering closes the read/watch race: the waiter registers
// before the first row read. An answer committed before that read
// is seen by the read itself; an answer committed after
// registration arrives as a Realtime change event and wakes the
// waiter. Either way the answer is reported only after a fresh row
// read from the database shows status answered with a non-empty
// answer — a change event is a wake-up hint, never the answer
// source, so a stale or fabricated answer cannot be reported.
//
// Concurrent waiters on one question all resolve on the answer
// (broadcast): an answer is read-only observation, not a consumed
// queue item, so every waiter re-reads the same stored row.
//
// Timeout and abort never delete or otherwise modify the question
// row: the wait simply stops holding. The per-question deadline is
// the stored timeout_at (set from timeout_ms at create); a wait
// request may impose a shorter timeout_ms of its own. This wait
// timeout is distinct from the transport long-poll hold, which
// only bounds a single messages poll.
package proxy

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"

	"togethercode/daemon/internal/postgrest"
	"togethercode/daemon/internal/realtime"
)

// Question statuses as stored on the row.
const (
	QuestionStatusPending  = "pending"
	QuestionStatusAnswered = "answered"
	QuestionStatusTimedOut = "timed_out"
)

// MaxPromptLength bounds one question prompt in runes. Prompts may
// span lines (a question is prose, not a reference token).
const MaxPromptLength = 4000

// CreateQuestionInput creates one pending question. TimeoutMS, when
// set and positive, converts to the stored timeout_at deadline;
// zero or absent means no per-question timeout.
type CreateQuestionInput struct {
	WorkspaceID   string
	AskingAgentID *string
	SessionID     *string
	Prompt        string
	TimeoutMS     *int64
}

// WaitQuestionInput bounds one blocking wait. TimeoutMS, when set
// and positive, is this wait's own deadline and overrides the
// stored timeout_at entirely: a longer request timeout holds
// past an earlier stored deadline, and a shorter one ends the
// hold sooner. With neither set the wait holds until answer,
// abort, or shutdown.
type WaitQuestionInput struct {
	WorkspaceID string
	TimeoutMS   *int64
}

// WaitQuestionResult is one resolved wait. Status is answered or
// timed_out; Question is the stored row as last read. On a timeout
// the row carries no answer.
type WaitQuestionResult struct {
	Question postgrest.QuestionRow
	Status   string
}

// CreateQuestion inserts one pending question row, then audits the
// creation. Validation failures happen before any store write.
func (s *Service) CreateQuestion(ctx context.Context, in CreateQuestionInput) (postgrest.QuestionRow, error) {
	if err := s.checkWorkspace(in.WorkspaceID); err != nil {
		return postgrest.QuestionRow{}, err
	}
	prompt, err := validText("prompt", in.Prompt, MaxPromptLength, true)
	if err != nil {
		return postgrest.QuestionRow{}, err
	}
	if prompt == "" {
		return postgrest.QuestionRow{}, invalidf("prompt is required")
	}
	var askingAgentID, sessionID *string
	if in.AskingAgentID != nil {
		v, err := validID("asking_agent_id", *in.AskingAgentID)
		if err != nil {
			return postgrest.QuestionRow{}, err
		}
		askingAgentID = &v
	}
	if in.SessionID != nil {
		v, err := validSessionID(*in.SessionID)
		if err != nil {
			return postgrest.QuestionRow{}, err
		}
		sessionID = &v
	}
	var timeoutAt *time.Time
	if in.TimeoutMS != nil {
		d, err := validTimeoutMS(*in.TimeoutMS)
		if err != nil {
			return postgrest.QuestionRow{}, err
		}
		if d > 0 {
			t := s.now().Add(d)
			timeoutAt = &t
		}
	}
	row, err := s.store.InsertQuestion(ctx, postgrest.QuestionInsert{
		WorkspaceID:   s.ws,
		AskingAgentID: askingAgentID,
		SessionID:     sessionID,
		Prompt:        prompt,
		TimeoutAt:     timeoutAt,
	})
	if err != nil {
		return postgrest.QuestionRow{}, wrapStore("create question", err)
	}
	payload := map[string]any{"question_id": row.ID}
	if askingAgentID != nil {
		payload["asking_agent_id"] = *askingAgentID
	}
	if sessionID != nil {
		payload["session_id"] = *sessionID
	}
	if err := s.appendAudit(ctx, EventQuestionCreated, payload); err != nil {
		return postgrest.QuestionRow{}, err
	}
	return row, nil
}

// GetQuestion reads one question by id.
func (s *Service) GetQuestion(ctx context.Context, id int64) (postgrest.QuestionRow, error) {
	if id <= 0 {
		return postgrest.QuestionRow{}, invalidf("question id must be positive")
	}
	row, err := s.store.GetQuestion(ctx, s.ws, id)
	if err != nil {
		return postgrest.QuestionRow{}, wrapStore("get question", err)
	}
	return row, nil
}

// WaitQuestion holds until the question is answered, the wait
// deadline elapses, or ctx is cancelled (client abort or server
// shutdown). It registers its wake-up channel before the first row
// read (see the package comment for the ordering argument) and
// reports an answer only from a stored row that satisfies the
// answered invariant. Timeout and abort leave the row untouched.
func (s *Service) WaitQuestion(ctx context.Context, id int64, in WaitQuestionInput) (WaitQuestionResult, error) {
	if id <= 0 {
		return WaitQuestionResult{}, invalidf("question id must be positive")
	}
	if err := s.checkWorkspace(in.WorkspaceID); err != nil {
		return WaitQuestionResult{}, err
	}
	var ownTimeout time.Duration
	if in.TimeoutMS != nil {
		d, err := validTimeoutMS(*in.TimeoutMS)
		if err != nil {
			return WaitQuestionResult{}, err
		}
		ownTimeout = d
	}

	wake, release := s.waiters.subscribe(id)
	defer release()

	row, err := s.store.GetQuestion(ctx, s.ws, id)
	if err != nil {
		if ctx.Err() != nil {
			return WaitQuestionResult{}, fmt.Errorf("proxy: wait question: %w", ctx.Err())
		}
		return WaitQuestionResult{}, wrapStore("wait question", err)
	}
	if questionAnswered(row) {
		return WaitQuestionResult{Question: row, Status: QuestionStatusAnswered}, nil
	}
	if row.Status == QuestionStatusTimedOut {
		return WaitQuestionResult{Question: row, Status: QuestionStatusTimedOut}, nil
	}

	var timer <-chan time.Time
	switch {
	case ownTimeout > 0:
		timer = s.clk.After(ownTimeout)
	case row.TimeoutAt != nil:
		if remaining := row.TimeoutAt.Sub(s.clk.Now()); remaining <= 0 {
			return s.waitTimedOut(ctx, id, row)
		} else {
			timer = s.clk.After(remaining)
		}
	}

	for {
		select {
		case <-ctx.Done():
			return WaitQuestionResult{}, fmt.Errorf("proxy: wait question: %w", ctx.Err())
		case <-timer:
			return s.waitTimedOut(ctx, id, row)
		case <-wake:
			fresh, err := s.store.GetQuestion(ctx, s.ws, id)
			if err != nil {
				if errors.Is(err, postgrest.ErrNotFound) {
					return WaitQuestionResult{}, wrapStore("wait question", err)
				}
				if ctx.Err() != nil {
					return WaitQuestionResult{}, fmt.Errorf("proxy: wait question: %w", ctx.Err())
				}
				// Transient read failure: the wake-up hint may
				// have raced the commit, or the read raced a
				// reconnect. Keep waiting on the existing
				// deadline; the next change re-wakes.
				s.logger.Warn("question wait re-read failed", "question_id", id, "error", err.Error())
				continue
			}
			row = fresh
			if questionAnswered(fresh) {
				return WaitQuestionResult{Question: fresh, Status: QuestionStatusAnswered}, nil
			}
			if fresh.Status == QuestionStatusTimedOut {
				return WaitQuestionResult{Question: fresh, Status: QuestionStatusTimedOut}, nil
			}
			// Early or unrelated wake: still pending, keep holding.
		}
	}
}

// waitTimedOut resolves a wait whose deadline elapsed. It re-reads
// once so an answer that landed just before the deadline still
// wins; the row itself is never modified.
func (s *Service) waitTimedOut(ctx context.Context, id int64, last postgrest.QuestionRow) (WaitQuestionResult, error) {
	fresh, err := s.store.GetQuestion(ctx, s.ws, id)
	if err != nil {
		if errors.Is(err, postgrest.ErrNotFound) {
			return WaitQuestionResult{}, wrapStore("wait question", err)
		}
		if ctx.Err() != nil {
			return WaitQuestionResult{}, fmt.Errorf("proxy: wait question: %w", ctx.Err())
		}
		s.logger.Warn("question wait timeout re-read failed", "question_id", id, "error", err.Error())
		return WaitQuestionResult{Question: last, Status: QuestionStatusTimedOut}, nil
	}
	if questionAnswered(fresh) {
		return WaitQuestionResult{Question: fresh, Status: QuestionStatusAnswered}, nil
	}
	return WaitQuestionResult{Question: fresh, Status: QuestionStatusTimedOut}, nil
}

// NotifyQuestionChange wakes every waiter on the changed question.
// The event is only a hint: waiters re-read the row and resolve
// solely from what the database holds. Non-question tables and
// other workspaces are ignored. It never blocks.
func (s *Service) NotifyQuestionChange(ev realtime.ChangeEvent) {
	if ev.Table != "questions" {
		return
	}
	if ev.HasWorkspaceID && ev.WorkspaceID != s.ws {
		return
	}
	id, err := strconv.ParseInt(strings.TrimSpace(ev.RecordID), 10, 64)
	if err != nil || id <= 0 {
		return
	}
	s.waiters.notify(id)
}

// questionAnswered reports whether row satisfies the answered
// invariant the schema enforces: answered status, a non-empty
// answer, and an answered_at timestamp.
func questionAnswered(row postgrest.QuestionRow) bool {
	return row.Status == QuestionStatusAnswered &&
		row.Answer != nil && strings.TrimSpace(*row.Answer) != "" &&
		row.AnsweredAt != nil
}

// validTimeoutMS converts a millisecond timeout to a duration.
// Zero means unset; negative and overflow-range values are invalid.
func validTimeoutMS(ms int64) (time.Duration, error) {
	if ms < 0 {
		return 0, invalidf("timeout_ms must not be negative")
	}
	if ms > int64(1<<63-1)/int64(time.Millisecond) {
		return 0, invalidf("timeout_ms is too large")
	}
	return time.Duration(ms) * time.Millisecond, nil
}

// questionWaiters is the broadcast wake-up registry for blocking
// waits: every subscriber on a question is woken by one change.
// Channels are buffered (1) and sends are non-blocking, so notify
// never stalls the change-stream consumer and a subscriber that
// has not yet reached its select still observes the wake.
type questionWaiters struct {
	mu   sync.Mutex
	subs map[int64]map[chan struct{}]struct{}
}

func newQuestionWaiters() *questionWaiters {
	return &questionWaiters{subs: map[int64]map[chan struct{}]struct{}{}}
}

func (h *questionWaiters) subscribe(id int64) (<-chan struct{}, func()) {
	ch := make(chan struct{}, 1)
	h.mu.Lock()
	set := h.subs[id]
	if set == nil {
		set = map[chan struct{}]struct{}{}
		h.subs[id] = set
	}
	set[ch] = struct{}{}
	h.mu.Unlock()
	var once sync.Once
	release := func() {
		once.Do(func() {
			h.mu.Lock()
			if set := h.subs[id]; set != nil {
				delete(set, ch)
				if len(set) == 0 {
					delete(h.subs, id)
				}
			}
			h.mu.Unlock()
		})
	}
	return ch, release
}

func (h *questionWaiters) notify(id int64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for ch := range h.subs[id] {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}

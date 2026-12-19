// Session registration for the loopback transport.
//
// The extension registers the OMP session id with its role on
// session_start and unregisters on shutdown. A session comes back
// with a fresh id after /new or a reconnect, so registration is
// repeatable and the newest main registration wins: exactly one main
// session is eligible for external messages at any time, and
// registering a new main session supersedes (deregisters) the
// previous one. Subagent and unknown sessions are never eligible;
// their polls time out empty so no content leaks by timing or body.
package transport

import (
	"errors"
	"fmt"
	"strings"
	"sync"
)

// Session roles accepted at registration.
const (
	RoleMain     = "main"
	RoleSubagent = "subagent"
)

// MaxSessionIDLength bounds one session identifier.
const MaxSessionIDLength = 256

var (
	// ErrInvalidSession is wrapped by registration validation errors.
	ErrInvalidSession = errors.New("transport: invalid session")
)

// Sessions is the thread-safe session registry.
type Sessions struct {
	mu     sync.Mutex
	byID   map[string]string
	mainID string
}

// NewSessions returns an empty registry.
func NewSessions() *Sessions {
	return &Sessions{byID: make(map[string]string)}
}

// Register records sessionID with role ("main" or "subagent").
// Registering a main session supersedes any previously registered
// main session, whose registration is dropped. Re-registering the
// same id updates its role.
func (s *Sessions) Register(sessionID, role string) error {
	id, err := validSessionID(sessionID)
	if err != nil {
		return err
	}
	role = strings.TrimSpace(role)
	if role != RoleMain && role != RoleSubagent {
		return fmt.Errorf("transport: session role %q is not main/subagent: %w", role, ErrInvalidSession)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if role == RoleMain {
		if s.mainID != "" && s.mainID != id {
			delete(s.byID, s.mainID)
		}
		s.mainID = id
	} else if s.mainID == id {
		s.mainID = ""
	}
	s.byID[id] = role
	return nil
}

// Unregister drops a session registration. It is idempotent:
// unregistering an unknown session is not an error.
func (s *Sessions) Unregister(sessionID string) {
	id := strings.TrimSpace(sessionID)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.mainID == id {
		s.mainID = ""
	}
	delete(s.byID, id)
}

// IsMain reports whether sessionID is the currently registered main
// session — the only session eligible for external messages.
func (s *Sessions) IsMain(sessionID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.mainID != "" && s.mainID == strings.TrimSpace(sessionID) && s.byID[s.mainID] == RoleMain
}

// Role returns the registered role for sessionID.
func (s *Sessions) Role(sessionID string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	role, ok := s.byID[strings.TrimSpace(sessionID)]
	return role, ok
}

// Stats returns operational counters (never session contents beyond
// counts) for the health endpoint.
func (s *Sessions) Stats() (registered int, mainRegistered bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.byID), s.mainID != ""
}

func validSessionID(sessionID string) (string, error) {
	id := strings.TrimSpace(sessionID)
	if id == "" {
		return "", fmt.Errorf("transport: session_id is required: %w", ErrInvalidSession)
	}
	if len(id) > MaxSessionIDLength {
		return "", fmt.Errorf("transport: session_id exceeds %d characters: %w", MaxSessionIDLength, ErrInvalidSession)
	}
	for _, r := range id {
		if r < 0x20 || r == 0x7f {
			return "", fmt.Errorf("transport: session_id contains control characters: %w", ErrInvalidSession)
		}
	}
	return id, nil
}

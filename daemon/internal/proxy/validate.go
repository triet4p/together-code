// Validation and the task state machine for the domain proxy.
//
// The daemon-side rules here are the validator: an invalid value or
// transition is rejected before any PostgREST write is issued. The
// database checks (state enum, blocked-reason check, foreign keys,
// dependency cycle trigger) remain a backstop, not the validator.
//
// Evidence boundary: evidence is accepted only as a bounded
// link/id/digest reference string. Body-shaped values (multiline,
// whitespace-bearing where a reference token is required, or over
// the length bounds) are rejected here and never reach a write; the
// schema stores only the three reference columns.
package proxy

import (
	"errors"
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Sentinel errors. Validation failures wrap ErrInvalid; illegal
// state transitions and optimistic-concurrency races wrap
// ErrInvalidTransition / ErrConflict; missing rows wrap ErrNotFound.
// Store failures are wrapped preserving the postgrest sentinels so
// callers can distinguish upstream auth/transport failure.
var (
	ErrInvalid           = errors.New("proxy: invalid request")
	ErrInvalidTransition = errors.New("proxy: invalid state transition")
	ErrConflict          = errors.New("proxy: conflict")
	ErrNotFound          = errors.New("proxy: not found")
	ErrInvalidConfig     = errors.New("proxy: invalid config")
)

func invalidf(format string, args ...any) error {
	return fmt.Errorf("%s: %w", fmt.Sprintf(format, args...), ErrInvalid)
}

// Bounds for reference-shaped and short-text fields.
const (
	MaxIDLength            = 256
	MaxTitleLength         = 500
	MaxBlockedFieldLength  = 1000
	MaxEvidenceLinkLength  = 2048
	MaxEvidenceRefIDLength = 256
	// MaxEvidenceDigestLength caps the hex part of an evidence
	// digest, after any optional algorithm prefix is removed.
	MaxEvidenceDigestLength = 128
	// MaxEvidenceDigestTotalLength caps the whole digest value,
	// prefix and separator included: the longest valid prefix
	// (20 chars) plus ":" plus the longest hex part (128).
	MaxEvidenceDigestTotalLength = 149
)

// Task states, in lifecycle order, with blocked as the explicit
// side state. Done is terminal.
const (
	TaskStatePending    = "pending"
	TaskStateReady      = "ready"
	TaskStateInProgress = "in_progress"
	TaskStateInReview   = "in_review"
	TaskStateDone       = "done"
	TaskStateBlocked    = "blocked"
)

// TaskStates lists every legal stored state.
var TaskStates = []string{
	TaskStatePending, TaskStateReady, TaskStateInProgress,
	TaskStateInReview, TaskStateDone, TaskStateBlocked,
}

// AllowedTransitions is the daemon-side transition table. A task may
// move only along these edges; staying in the same state is not a
// transition and is handled as a field update. Done has no outgoing
// edges: a done task is frozen.
//
//	pending     -> ready, blocked
//	ready       -> in_progress, pending, blocked
//	in_progress -> in_review, ready, blocked
//	in_review   -> done, in_progress, blocked
//	blocked     -> ready
//	done        -> (terminal)
var AllowedTransitions = map[string][]string{
	TaskStatePending:    {TaskStateReady, TaskStateBlocked},
	TaskStateReady:      {TaskStateInProgress, TaskStatePending, TaskStateBlocked},
	TaskStateInProgress: {TaskStateInReview, TaskStateReady, TaskStateBlocked},
	TaskStateInReview:   {TaskStateDone, TaskStateInProgress, TaskStateBlocked},
	TaskStateBlocked:    {TaskStateReady},
	TaskStateDone:       {},
}

// EntryStates are the states a task may be created in. Creating
// directly in_progress/in_review/done would skip the lifecycle, so
// those are rejected at create; blocked creation still requires the
// explicit reason and next action.
var EntryStates = map[string]bool{
	TaskStatePending: true,
	TaskStateReady:   true,
	TaskStateBlocked: true,
}

// CanTransition reports whether moving from one state to a different
// state is allowed by AllowedTransitions.
func CanTransition(from, to string) bool {
	for _, allowed := range AllowedTransitions[from] {
		if allowed == to {
			return true
		}
	}
	return false
}

func validTaskState(state string) bool {
	for _, s := range TaskStates {
		if s == state {
			return true
		}
	}
	return false
}

// validID checks a single-token identifier (agent, workspace,
// assignee): required shape, no whitespace or control characters.
func validID(name, v string) (string, error) {
	v = strings.TrimSpace(v)
	if v == "" {
		return "", invalidf("%s is required", name)
	}
	if utf8.RuneCountInString(v) > MaxIDLength {
		return "", invalidf("%s exceeds %d characters", name, MaxIDLength)
	}
	for _, r := range v {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			return "", invalidf("%s must be a single token without whitespace", name)
		}
	}
	return v, nil
}

// validSessionID checks an ephemeral session identifier: bounded,
// no control characters (mirrors the transport session rule).
func validSessionID(v string) (string, error) {
	v = strings.TrimSpace(v)
	if v == "" {
		return "", invalidf("session_id is required")
	}
	if utf8.RuneCountInString(v) > MaxIDLength {
		return "", invalidf("session_id exceeds %d characters", MaxIDLength)
	}
	for _, r := range v {
		if r < 0x20 || r == 0x7f {
			return "", invalidf("session_id contains control characters")
		}
	}
	return v, nil
}

// validText checks bounded short text and returns it trimmed.
// Newlines are rejected unless allowNewline is set (blocked reason /
// next action may span lines; titles and references may not).
func validText(name, v string, maxLen int, allowNewline bool) (string, error) {
	v = strings.TrimSpace(v)
	if utf8.RuneCountInString(v) > maxLen {
		return "", invalidf("%s exceeds %d characters", name, maxLen)
	}
	for _, r := range v {
		if unicode.IsControl(r) && !(allowNewline && r == '\n') && r != '\t' {
			return "", invalidf("%s contains control characters", name)
		}
		if !allowNewline && (r == '\n' || r == '\r') {
			return "", invalidf("%s must be a single line", name)
		}
	}
	return v, nil
}

// validEvidenceLink accepts a single-line link or path reference:
// no whitespace or control characters anywhere, within the bound,
// shaped as scheme://rest, an absolute path, or a relative path
// containing a separator. A multiline or space-bearing value is
// body-shaped and rejected.
func validEvidenceLink(v string) (string, error) {
	v = strings.TrimSpace(v)
	if v == "" {
		return "", invalidf("evidence_link must not be empty when provided")
	}
	if utf8.RuneCountInString(v) > MaxEvidenceLinkLength {
		return "", invalidf("evidence_link exceeds %d characters", MaxEvidenceLinkLength)
	}
	for _, r := range v {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			return "", invalidf("evidence_link must be a single bounded link reference without whitespace")
		}
	}
	if strings.Contains(v, "://") {
		scheme, rest, _ := strings.Cut(v, "://")
		if !validURLScheme(scheme) || rest == "" {
			return "", invalidf("evidence_link is not a valid link reference")
		}
		return v, nil
	}
	if strings.HasPrefix(v, "/") {
		if len(v) == 1 {
			return "", invalidf("evidence_link is not a valid link reference")
		}
		return v, nil
	}
	if strings.Contains(v, "/") {
		return v, nil
	}
	return "", invalidf("evidence_link must be a link or path reference")
}

// validEvidenceRefID accepts a bounded single-token reference id.
func validEvidenceRefID(v string) (string, error) {
	v = strings.TrimSpace(v)
	if v == "" {
		return "", invalidf("evidence_ref_id must not be empty when provided")
	}
	if utf8.RuneCountInString(v) > MaxEvidenceRefIDLength {
		return "", invalidf("evidence_ref_id exceeds %d characters", MaxEvidenceRefIDLength)
	}
	for _, r := range v {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			return "", invalidf("evidence_ref_id must be a bounded reference without whitespace")
		}
	}
	return v, nil
}

// validEvidenceDigest accepts an optional algorithm prefix
// (for example "sha256:") followed by hex of a standard digest
// length (32/40/64/128 hex characters). The length cap applies
// to the hex part after the optional prefix; the whole value,
// prefix and separator included, is bounded by
// MaxEvidenceDigestTotalLength.
func validEvidenceDigest(v string) (string, error) {
	v = strings.TrimSpace(v)
	if v == "" {
		return "", invalidf("evidence_digest must not be empty when provided")
	}
	if utf8.RuneCountInString(v) > MaxEvidenceDigestTotalLength {
		return "", invalidf("evidence_digest exceeds %d characters", MaxEvidenceDigestTotalLength)
	}
	hexPart := v
	if prefix, rest, found := strings.Cut(v, ":"); found {
		if !validDigestPrefix(prefix) || rest == "" {
			return "", invalidf("evidence_digest is not a valid digest reference")
		}
		hexPart = rest
	}
	if utf8.RuneCountInString(hexPart) > MaxEvidenceDigestLength {
		return "", invalidf("evidence_digest hex part exceeds %d characters", MaxEvidenceDigestLength)
	}
	switch len(hexPart) {
	case 32, 40, 64, 128:
	default:
		return "", invalidf("evidence_digest is not a valid digest reference")
	}
	for _, r := range hexPart {
		if !isHexDigit(r) {
			return "", invalidf("evidence_digest is not a valid digest reference")
		}
	}
	return v, nil
}

func validURLScheme(s string) bool {
	if len(s) < 2 || len(s) > 20 {
		return false
	}
	for i, r := range s {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z':
		case i > 0 && (r >= '0' && r <= '9' || r == '+' || r == '-' || r == '.'):
		default:
			return false
		}
	}
	return true
}

func validDigestPrefix(s string) bool {
	if len(s) < 2 || len(s) > 20 {
		return false
	}
	for i, r := range s {
		switch {
		case r >= 'a' && r <= 'z':
		case i > 0 && (r >= '0' && r <= '9' || r == '-'):
		default:
			return false
		}
	}
	return true
}

func isHexDigit(r rune) bool {
	return r >= '0' && r <= '9' || r >= 'a' && r <= 'f' || r >= 'A' && r <= 'F'
}

func strPtrValue(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

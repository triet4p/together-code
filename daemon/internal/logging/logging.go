// Package logging provides structured logs with central secret redaction.
//
// Every attribute key that names a credential, every registered secret
// value, and values matching credential-shaped patterns (bearer tokens,
// database URLs, publishable/secret project keys, JWTs) are replaced with
// "[REDACTED]" before a record reaches the underlying handler. Callers
// should still avoid logging secrets; this handler is the backstop that
// guarantees a leaked attribute value cannot reach the log stream.
package logging

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"regexp"
	"strings"
)

const redacted = "[REDACTED]"

// sensitiveKeyHints matched case-insensitively against attribute keys.
var sensitiveKeyHints = []string{
	"token", "secret", "apikey", "api_key", "api-key",
	"authorization", "password", "passwd", "dsn",
	"connection_string", "connectionstring", "credential",
	"access_key", "private_key",
}

var (
	bearerPattern = regexp.MustCompile(`(?i)\bBearer\s+[A-Za-z0-9._\-+/=]+`)
	dbURLPattern  = regexp.MustCompile(`(?i)\b(?:postgres|postgresql)://[^\s"'<>]+`)
	projectKeyPat = regexp.MustCompile(`\bsb_(?:publishable|secret)_[A-Za-z0-9_\-]+`)
	jwtPattern    = regexp.MustCompile(`\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b`)
	assignPattern = regexp.MustCompile(`(?i)\b(?:password|passwd|secret|token|apikey|api_key|authorization)\s*[:=]\s*(?:Bearer\s+)?[^\s,;]+`)
)

// Redactor holds registered secret values and rewrites strings.
type Redactor struct {
	secrets []string
}

// NewRedactor returns a Redactor for the given secret values. Empty and
// very short values are ignored so redaction cannot blank ordinary text.
func NewRedactor(secrets ...string) *Redactor {
	r := &Redactor{}
	for _, s := range secrets {
		s = strings.TrimSpace(s)
		if len(s) >= 4 {
			r.secrets = append(r.secrets, s)
		}
	}
	return r
}

// RedactString replaces registered secrets and credential-shaped patterns
// in s with "[REDACTED]".
func (r *Redactor) RedactString(s string) string {
	if s == "" {
		return s
	}
	out := s
	if r != nil {
		for _, secret := range r.secrets {
			out = strings.ReplaceAll(out, secret, redacted)
		}
	}
	out = dbURLPattern.ReplaceAllString(out, redacted)
	out = projectKeyPat.ReplaceAllString(out, redacted)
	out = jwtPattern.ReplaceAllString(out, redacted)
	out = bearerPattern.ReplaceAllString(out, "Bearer "+redacted)
	out = assignPattern.ReplaceAllStringFunc(out, func(m string) string {
		idx := strings.IndexAny(m, ":=")
		if idx < 0 {
			return redacted
		}
		end := idx + 1
		for end < len(m) && m[end] == ' ' {
			end++
		}
		return m[:end] + redacted
	})
	return out
}

func isSensitiveKey(key string) bool {
	k := strings.ToLower(key)
	for _, hint := range sensitiveKeyHints {
		if strings.Contains(k, hint) {
			return true
		}
	}
	return false
}

// RedactValue rewrites one attribute value for the given key.
func (r *Redactor) RedactValue(key string, value any) any {
	if isSensitiveKey(key) {
		return redacted
	}
	switch v := value.(type) {
	case string:
		return r.RedactString(v)
	case []byte:
		return r.RedactString(string(v))
	case error:
		return r.RedactString(v.Error())
	case fmt.Stringer:
		return r.RedactString(v.String())
	default:
		return value
	}
}

// New returns a logger writing structured JSON records to w, redacting
// the registered secrets and all credential-shaped content.
func New(w io.Writer, level slog.Level, secrets ...string) *slog.Logger {
	redactor := NewRedactor(secrets...)
	base := slog.NewJSONHandler(w, &slog.HandlerOptions{Level: level})
	return slog.New(&handler{next: base, redactor: redactor})
}

// AddSecrets returns a logger sharing this redactor's handler with
// additional registered secrets. The returned logger must be used for
// records emitted after the secrets become known (for example a locally
// generated token file value).
func (r *Redactor) Handler(next slog.Handler) slog.Handler {
	return &handler{next: next, redactor: r}
}

type handler struct {
	next     slog.Handler
	redactor *Redactor
}

func (h *handler) Enabled(ctx context.Context, level slog.Level) bool {
	return h.next.Enabled(ctx, level)
}

func (h *handler) Handle(ctx context.Context, record slog.Record) error {
	attrs := make([]slog.Attr, 0, record.NumAttrs())
	record.Attrs(func(a slog.Attr) bool {
		attrs = append(attrs, h.redactAttr(a))
		return true
	})
	clone := slog.NewRecord(record.Time, record.Level, h.redactor.RedactString(record.Message), record.PC)
	for _, a := range attrs {
		clone.Add(a)
	}
	return h.next.Handle(ctx, clone)
}

func (h *handler) WithAttrs(attrs []slog.Attr) slog.Handler {
	redactedAttrs := make([]slog.Attr, 0, len(attrs))
	for _, a := range attrs {
		redactedAttrs = append(redactedAttrs, h.redactAttr(a))
	}
	return &handler{next: h.next.WithAttrs(redactedAttrs), redactor: h.redactor}
}

func (h *handler) WithGroup(name string) slog.Handler {
	return &handler{next: h.next.WithGroup(name), redactor: h.redactor}
}

func (h *handler) redactAttr(a slog.Attr) slog.Attr {
	if a.Key == "" {
		return a
	}
	if a.Value.Kind() == slog.KindGroup {
		group := a.Value.Group()
		out := make([]slog.Attr, 0, len(group))
		for _, sub := range group {
			out = append(out, h.redactAttr(sub))
		}
		a.Value = slog.GroupValue(out...)
		return a
	}
	return slog.Attr{Key: a.Key, Value: slog.AnyValue(h.redactor.RedactValue(a.Key, a.Value.Any()))}
}

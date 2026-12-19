package logging

import (
	"bytes"
	"errors"
	"log/slog"
	"strings"
	"testing"
)

const fakeSecret = "fake-secret-value-for-tests-98765"

func TestRedactionNeverLeaksFakeSecrets(t *testing.T) {
	var buf bytes.Buffer
	logger := New(&buf, slog.LevelDebug, fakeSecret)
	logger.Info("connecting with "+fakeSecret+" and postgres://user:hunter2fake@example.invalid/db",
		"api_key", fakeSecret,
		"access_token", "fake-access-token-111",
		"authorization", "Bearer fake-bearer-token-222",
		"note", "the key is "+fakeSecret+" ok",
		"error", errors.New("dial failed for postgres://user:hunter2fake@example.invalid/db token="+fakeSecret),
		"nested", slog.Group("creds", slog.String("password", "fake-password-333")),
	)
	logger.Info("publishable sb_publishable_fakevalue123 and sb_secret_fakevalue456 in message")
	out := buf.String()
	for _, leaked := range []string{
		fakeSecret, "hunter2fake", "fake-access-token-111",
		"fake-bearer-token-222", "fake-password-333",
		"sb_publishable_fakevalue123", "sb_secret_fakevalue456",
	} {
		if strings.Contains(out, leaked) {
			t.Errorf("log output leaks %q:\n%s", leaked, out)
		}
	}
	if !strings.Contains(out, "[REDACTED]") {
		t.Errorf("expected redaction marker in output:\n%s", out)
	}
	if !strings.Contains(out, "connecting with") {
		t.Errorf("expected ordinary message text preserved:\n%s", out)
	}
}

func TestRedactStringPatterns(t *testing.T) {
	r := NewRedactor(fakeSecret)
	cases := map[string]string{
		"plain " + fakeSecret + " text":                "plain [REDACTED] text",
		"Authorization: Bearer abc.def-123":            "Authorization: [REDACTED]",
		"dsn=postgresql://u:p@h/db":                    "dsn=[REDACTED]",
		"key sb_secret_abc123DEF":                      "key [REDACTED]",
		"jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig": "jwt [REDACTED]",
	}
	for in, want := range cases {
		if got := r.RedactString(in); got != want {
			t.Errorf("RedactString(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestSensitiveKeyValuesAlwaysRedacted(t *testing.T) {
	r := NewRedactor()
	for _, key := range []string{"token", "API_KEY", "access_token", "password", "authorization", "dsn", "client_secret"} {
		if got := r.RedactValue(key, "anything-12345"); got != "[REDACTED]" {
			t.Errorf("RedactValue(%q) = %v, want [REDACTED]", key, got)
		}
	}
	if got := r.RedactValue("workspace_id", "ws-123"); got != "ws-123" {
		t.Errorf("non-sensitive value altered: %v", got)
	}
}

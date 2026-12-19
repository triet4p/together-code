// Package postgrest is a minimal standard-library PostgREST write
// client for daemon liveness writes: the workspace registry upsert and
// agent heartbeat upserts.
//
// Credentials come from daemon config: the project API key is sent as
// the apikey header and, when a scoped access token is configured, as
// the bearer token; otherwise the API key itself is the bearer token.
// Credential values are placed only in request headers — never in
// URLs, error values, or logs. Callers should pass a redacting logger
// (see the logging package); error bodies are snippet-truncated and
// redacted through the configured redactor when one is supplied.
//
// Transient failures (transport errors, 429, 5xx) retry with capped
// exponential backoff. Auth and validation failures are not retried.
package postgrest

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"strings"
	"time"

	"togethercode/daemon/internal/logging"
)

// Agent statuses stored on the agents row.
const (
	AgentStatusOnline          = "online"
	AgentStatusStale           = "stale"
	AgentStatusAttentionNeeded = "attention_needed"
	AgentStatusOffline         = "offline"
)

// Sentinel errors wrapped by the typed HTTP errors below.
var (
	ErrInvalidConfig = errors.New("postgrest: invalid config")
	ErrHTTPStatus    = errors.New("postgrest: unexpected HTTP status")
	ErrUnauthorized  = errors.New("postgrest: unauthorized")
	ErrTransport     = errors.New("postgrest: transport failure")
)

// HTTPError surfaces a non-success PostgREST response. Body is a short,
// redacted snippet of the response body for diagnosis; it never
// contains request credentials.
type HTTPError struct {
	StatusCode int
	Body       string
}

func (e *HTTPError) Error() string {
	if e.Body != "" {
		return fmt.Sprintf("postgrest: HTTP %d: %s", e.StatusCode, e.Body)
	}
	return fmt.Sprintf("postgrest: HTTP %d", e.StatusCode)
}

func (e *HTTPError) Is(target error) bool {
	if target == ErrUnauthorized && (e.StatusCode == http.StatusUnauthorized || e.StatusCode == http.StatusForbidden) {
		return true
	}
	return target == ErrHTTPStatus
}

// RetryConfig bounds per-request retries on transient failures.
type RetryConfig struct {
	MaxAttempts int           // total attempts including the first; default 3
	BaseDelay   time.Duration // default 200ms
	MaxDelay    time.Duration // default 5s
	RandFloat   func() float64
	Sleep       func(ctx context.Context, d time.Duration) error
}

// Config configures a Client. BaseURL is the project URL
// (https://<ref>.supabase.co); paths are appended under /rest/v1/.
type Config struct {
	BaseURL     string
	APIKey      string
	AccessToken string // optional scoped bearer token; falls back to APIKey
	HTTPClient  *http.Client
	Logger      *slog.Logger
	Redactor    *logging.Redactor
	Retry       RetryConfig
}

type retrySettings struct {
	maxAttempts int
	baseDelay   time.Duration
	maxDelay    time.Duration
	randFloat   func() float64
	sleep       func(ctx context.Context, d time.Duration) error
}

// Client is a minimal PostgREST writer.
type Client struct {
	baseURL    string
	apiKey     string
	accessTok  string
	httpClient *http.Client
	logger     *slog.Logger
	redactor   *logging.Redactor
	retry      retrySettings
}

// New validates cfg. Errors name the offending field and never contain
// credential values.
func New(cfg Config) (*Client, error) {
	base := strings.TrimSpace(cfg.BaseURL)
	if base == "" {
		return nil, fmt.Errorf("postgrest: base_url is required: %w", ErrInvalidConfig)
	}
	base = strings.TrimRight(base, "/")
	if !strings.Contains(base, "://") {
		return nil, fmt.Errorf("postgrest: base_url must include a scheme: %w", ErrInvalidConfig)
	}
	apiKey := strings.TrimSpace(cfg.APIKey)
	if apiKey == "" {
		return nil, fmt.Errorf("postgrest: api_key is required: %w", ErrInvalidConfig)
	}
	hc := cfg.HTTPClient
	if hc == nil {
		hc = &http.Client{Timeout: 15 * time.Second}
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	rs := retrySettings{
		maxAttempts: cfg.Retry.MaxAttempts,
		baseDelay:   cfg.Retry.BaseDelay,
		maxDelay:    cfg.Retry.MaxDelay,
		randFloat:   cfg.Retry.RandFloat,
		sleep:       cfg.Retry.Sleep,
	}
	if rs.maxAttempts == 0 {
		rs.maxAttempts = 3
	}
	if rs.maxAttempts < 0 {
		return nil, fmt.Errorf("postgrest: retry max_attempts: %w", ErrInvalidConfig)
	}
	if rs.baseDelay == 0 {
		rs.baseDelay = 200 * time.Millisecond
	}
	if rs.baseDelay < 0 {
		return nil, fmt.Errorf("postgrest: retry base_delay: %w", ErrInvalidConfig)
	}
	if rs.maxDelay == 0 {
		rs.maxDelay = 5 * time.Second
	}
	if rs.maxDelay < rs.baseDelay {
		return nil, fmt.Errorf("postgrest: retry max_delay must be >= base_delay: %w", ErrInvalidConfig)
	}
	if rs.randFloat == nil {
		rs.randFloat = randFloat64
	}
	if rs.sleep == nil {
		rs.sleep = sleepCtx
	}
	return &Client{
		baseURL:    base,
		apiKey:     apiKey,
		accessTok:  strings.TrimSpace(cfg.AccessToken),
		httpClient: hc,
		logger:     logger,
		redactor:   cfg.Redactor,
		retry:      rs,
	}, nil
}

func randFloat64() float64 { return rand.Float64() }

func sleepCtx(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

func (c *Client) redact(s string) string {
	if c.redactor != nil {
		return c.redactor.RedactString(s)
	}
	return logging.NewRedactor(c.apiKey, c.accessTok).RedactString(s)
}

func (c *Client) bearer() string {
	if c.accessTok != "" {
		return c.accessTok
	}
	return c.apiKey
}

// WorkspaceUpsert is the workspaces registry row.
type WorkspaceUpsert struct {
	ID          string
	DisplayName string
}

// AgentUpsert is one agents heartbeat row. Status must be one of the
// AgentStatus* values; LastHeartbeatAt is sent when non-zero.
type AgentUpsert struct {
	WorkspaceID     string
	AgentID         string
	Role            string // "main" or "subagent"
	SessionID       string
	Status          string
	LastHeartbeatAt time.Time
}

var errInvalidValue = errors.New("invalid value")

// UpsertWorkspace registers or updates the workspace registry row by
// its id, so the phone can select workspaces by display name while all
// routing keys on workspace_id.
func (c *Client) UpsertWorkspace(ctx context.Context, ws WorkspaceUpsert) error {
	id := strings.TrimSpace(ws.ID)
	name := strings.TrimSpace(ws.DisplayName)
	if id == "" {
		return fmt.Errorf("postgrest: workspace id is required: %w", errInvalidValue)
	}
	if name == "" {
		return fmt.Errorf("postgrest: workspace display_name is required: %w", errInvalidValue)
	}
	body, err := json.Marshal(map[string]string{
		"id":           id,
		"display_name": name,
	})
	if err != nil {
		return fmt.Errorf("postgrest: marshal workspace upsert: %w", err)
	}
	return c.do(ctx, http.MethodPost, "workspaces", "on_conflict=id", body, "resolution=merge-duplicates,return=minimal")
}

// UpsertAgent registers or updates one agent row by
// (workspace_id, agent_id), carrying role, session, status, and the
// liveness timestamp.
func (c *Client) UpsertAgent(ctx context.Context, ag AgentUpsert) error {
	workspaceID := strings.TrimSpace(ag.WorkspaceID)
	agentID := strings.TrimSpace(ag.AgentID)
	role := strings.TrimSpace(ag.Role)
	status := strings.TrimSpace(ag.Status)
	if workspaceID == "" {
		return fmt.Errorf("postgrest: agent workspace_id is required: %w", errInvalidValue)
	}
	if agentID == "" {
		return fmt.Errorf("postgrest: agent agent_id is required: %w", errInvalidValue)
	}
	if role != "main" && role != "subagent" {
		return fmt.Errorf("postgrest: agent role %q is not main/subagent: %w", role, errInvalidValue)
	}
	switch status {
	case AgentStatusOnline, AgentStatusStale, AgentStatusAttentionNeeded, AgentStatusOffline:
	default:
		return fmt.Errorf("postgrest: agent status %q is not a known liveness state: %w", status, errInvalidValue)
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
	body, err := json.Marshal(row)
	if err != nil {
		return fmt.Errorf("postgrest: marshal agent upsert: %w", err)
	}
	return c.do(ctx, http.MethodPost, "agents", "on_conflict=workspace_id,agent_id", body, "resolution=merge-duplicates,return=minimal")
}

func (c *Client) do(ctx context.Context, method, table, query string, body []byte, prefer string) error {
	var lastErr error
	for attempt := range c.retry.maxAttempts {
		if attempt > 0 {
			delay := backoffDelay(attempt-1, c.retry.baseDelay, c.retry.maxDelay, c.retry.randFloat)
			c.logger.Warn("postgrest retrying transient failure",
				"table", table, "attempt", attempt, "retry_delay", delay.String())
			if err := c.retry.sleep(ctx, delay); err != nil {
				return fmt.Errorf("postgrest: retry sleep for %s: %w", table, err)
			}
		}
		status, _, retryable, err := c.attemptOnce(ctx, method, table, query, body, prefer)
		if err == nil {
			c.logger.Info("postgrest write ok", "table", table, "status", status)
			return nil
		}
		lastErr = err
		if !retryable {
			return err
		}
		c.logger.Warn("postgrest transient failure",
			"table", table, "attempt", attempt+1, "error", err.Error())
	}
	if lastErr != nil {
		return fmt.Errorf("postgrest: %s write failed after %d attempts: %w", table, c.retry.maxAttempts, lastErr)
	}
	return fmt.Errorf("postgrest: %s write failed: %w", table, ErrTransport)
}

func (c *Client) attemptOnce(ctx context.Context, method, table, query string, body []byte, prefer string) (int, string, bool, error) {
	url := c.baseURL + "/rest/v1/" + table + "?" + query
	req, err := http.NewRequestWithContext(ctx, method, url, bytes.NewReader(body))
	if err != nil {
		return 0, "", false, fmt.Errorf("postgrest: build request for %s: %w", table, ErrInvalidConfig)
	}
	req.Header.Set("apikey", c.apiKey)
	req.Header.Set("Authorization", "Bearer "+c.bearer())
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Prefer", prefer)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		// Transport errors carry the URL (which holds no credential);
		// still redact through the configured secrets before wrapping.
		return 0, "", true, fmt.Errorf("postgrest: %s: %s: %w", table, c.redact(err.Error()), ErrTransport)
	}
	defer func() { _ = resp.Body.Close() }()
	snippet := ""
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		snippet = c.redact(strings.TrimSpace(string(raw)))
	} else {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	}
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return resp.StatusCode, "", false, nil
	}
	retryable := resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500
	return resp.StatusCode, snippet, retryable, &HTTPError{StatusCode: resp.StatusCode, Body: snippet}
}

// BackoffDelay returns an equal-jitter exponential delay: half the
// capped exponential delay plus up to half again from randFloat in
// [0,1). attempt 0 is the first retry. Pure given randFloat.
func BackoffDelay(attempt int, base, max time.Duration, randFloat func() float64) time.Duration {
	return backoffDelay(attempt, base, max, randFloat)
}

func backoffDelay(attempt int, base, max time.Duration, randFloat func() float64) time.Duration {
	if base <= 0 {
		base = 200 * time.Millisecond
	}
	if max < base {
		max = base
	}
	if attempt < 0 {
		attempt = 0
	}
	exp := base
	for range attempt {
		exp *= 2
		if exp >= max {
			exp = max
			break
		}
	}
	half := exp / 2
	r := 0.0
	if randFloat != nil {
		r = randFloat()
	}
	if r < 0 {
		r = 0
	}
	if r >= 1 {
		r = 0.999999
	}
	return half + time.Duration(r*float64(half))
}

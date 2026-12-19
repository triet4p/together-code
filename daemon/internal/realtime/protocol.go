// Package realtime subscribes to Supabase Realtime postgres_changes for
// one workspace over the Phoenix channel protocol (vsn 1.0.0 JSON framing),
// using only the standard library.
//
// Subscriptions are filtered server-side by workspace_id. The optional
// scoped access token is placed only in the join payload and is never
// logged or minted here; when it is empty the server falls back to the
// connection API key. Connection state is exposed for the health endpoint
// and for fallback switching.
package realtime

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"time"
)

const (
	realtimeWSPath = "/realtime/v1/websocket"
	realtimeVSN    = "1.0.0"

	// DefaultHeartbeatInterval is the keepalive cadence. The protocol
	// requires a heartbeat at least every 25 seconds.
	DefaultHeartbeatInterval = 15 * time.Second
	MaxHeartbeatInterval     = 25 * time.Second

	DefaultBackoffMin = time.Second
	DefaultBackoffMax = 30 * time.Second

	DefaultDispatchBuffer = 64
)

// Change event types delivered by postgres_changes subscriptions.
const (
	EventInsert = "INSERT"
	EventUpdate = "UPDATE"
	EventDelete = "DELETE"
	EventAll    = "*"
)

// DefaultTables are the workspace-scoped tables the daemon subscribes to.
// The workspaces table itself carries no workspace_id column and is not
// subscribed.
var DefaultTables = []string{
	"agents",
	"plans",
	"tasks",
	"task_dependencies",
	"questions",
	"inbox",
	"events",
}

// Message is one vsn 1.0.0 Phoenix-channel JSON message.
type Message struct {
	Topic   string          `json:"topic"`
	Event   string          `json:"event"`
	Payload json.RawMessage `json:"payload,omitempty"`
	Ref     string          `json:"ref,omitempty"`
	JoinRef string          `json:"join_ref,omitempty"`
}

// DeriveWSURL builds the Realtime WebSocket URL from a project URL and API
// key: https://<ref>.supabase.co -> wss://<ref>.supabase.co/realtime/v1/
// websocket?apikey=<key>&vsn=1.0.0. Plain http (and loopback ws URLs) map
// to ws:// so the same code runs against a local mock server. The result
// carries the API key and must never be logged raw; use RedactedURL.
func DeriveWSURL(supabaseURL, apiKey string) (string, error) {
	if strings.TrimSpace(apiKey) == "" {
		return "", fmt.Errorf("realtime: api key is empty")
	}
	u, err := url.Parse(strings.TrimSpace(supabaseURL))
	if err != nil {
		return "", fmt.Errorf("realtime: parse supabase url: %w", err)
	}
	switch u.Scheme {
	case "https", "wss":
		u.Scheme = "wss"
	case "http", "ws":
		u.Scheme = "ws"
	default:
		return "", fmt.Errorf("realtime: unsupported supabase url scheme %q", u.Scheme)
	}
	if u.Host == "" {
		return "", fmt.Errorf("realtime: supabase url has no host")
	}
	u.Path = realtimeWSPath
	u.RawPath = ""
	u.User = nil
	u.Fragment = ""
	q := url.Values{}
	q.Set("apikey", apiKey)
	q.Set("vsn", realtimeVSN)
	u.RawQuery = q.Encode()
	return u.String(), nil
}

// RedactedURL returns scheme://host/path with the query (which carries the
// API key) stripped, safe for logging.
func RedactedURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return "<unparseable-url>"
	}
	u.RawQuery = ""
	u.User = nil
	return u.String()
}

// BuildFilter renders a PostgREST-style equality filter, quoting the value
// when it contains reserved characters (comma, parentheses, quote).
func BuildFilter(column, value string) (string, error) {
	if strings.TrimSpace(column) == "" {
		return "", fmt.Errorf("realtime: filter column is empty")
	}
	if strings.TrimSpace(value) == "" {
		return "", fmt.Errorf("realtime: filter value is empty")
	}
	if strings.ContainsAny(value, ",()\"") {
		escaped := strings.ReplaceAll(strings.ReplaceAll(value, `\`, `\\`), `"`, `\"`)
		return fmt.Sprintf("%s=eq.\"%s\"", column, escaped), nil
	}
	return column + "=eq." + value, nil
}

// PostgresChangeConfig is one config.postgres_changes[] subscription entry.
type PostgresChangeConfig struct {
	Event  string `json:"event"`
	Schema string `json:"schema"`
	Table  string `json:"table"`
	Filter string `json:"filter,omitempty"`
}

// SubscriptionsFor builds one wildcard subscription per table, each
// filtered server-side to the given workspace.
func SubscriptionsFor(workspaceID, schema string, tables []string) ([]PostgresChangeConfig, error) {
	if strings.TrimSpace(workspaceID) == "" {
		return nil, fmt.Errorf("realtime: workspace_id is empty")
	}
	if strings.TrimSpace(schema) == "" {
		return nil, fmt.Errorf("realtime: schema is empty")
	}
	if len(tables) == 0 {
		return nil, fmt.Errorf("realtime: no subscribed tables")
	}
	filter, err := BuildFilter("workspace_id", workspaceID)
	if err != nil {
		return nil, fmt.Errorf("realtime: build workspace filter: %w", err)
	}
	out := make([]PostgresChangeConfig, 0, len(tables))
	for _, table := range tables {
		out = append(out, PostgresChangeConfig{
			Event:  EventAll,
			Schema: schema,
			Table:  table,
			Filter: filter,
		})
	}
	return out, nil
}

type joinPayload struct {
	Config struct {
		Broadcast struct {
			Ack  bool `json:"ack"`
			Self bool `json:"self"`
		} `json:"broadcast"`
		Presence struct {
			Enabled bool `json:"enabled"`
		} `json:"presence"`
		PostgresChanges []PostgresChangeConfig `json:"postgres_changes"`
		Private         bool                   `json:"private"`
	} `json:"config"`
	AccessToken string `json:"access_token,omitempty"`
}

// BuildJoinMessage builds the phx_join message for topic "realtime:<suffix>".
// An empty accessToken omits the field; the server then falls back to the
// connection API key, per the protocol doc.
func BuildJoinMessage(topicSuffix string, changes []PostgresChangeConfig, accessToken, ref, joinRef string) (Message, error) {
	if strings.TrimSpace(topicSuffix) == "" {
		return Message{}, fmt.Errorf("realtime: topic suffix is empty")
	}
	if len(changes) == 0 {
		return Message{}, fmt.Errorf("realtime: join needs at least one postgres_changes entry")
	}
	for _, cfg := range changes {
		if cfg.Event == "" || cfg.Schema == "" || cfg.Table == "" {
			return Message{}, fmt.Errorf("realtime: postgres_changes entry needs event, schema and table")
		}
	}
	var p joinPayload
	p.Config.PostgresChanges = changes
	p.AccessToken = accessToken
	raw, err := json.Marshal(p)
	if err != nil {
		return Message{}, fmt.Errorf("realtime: marshal join payload: %w", err)
	}
	return Message{
		Topic:   "realtime:" + topicSuffix,
		Event:   "phx_join",
		Payload: raw,
		Ref:     ref,
		JoinRef: joinRef,
	}, nil
}

// HeartbeatMessage builds the keepalive push on the special "phoenix" topic.
func HeartbeatMessage(ref string) Message {
	return Message{
		Topic:   "phoenix",
		Event:   "heartbeat",
		Payload: json.RawMessage(`{}`),
		Ref:     ref,
	}
}

// LeaveMessage builds the graceful phx_leave message for a joined topic.
func LeaveMessage(topic, ref, joinRef string) Message {
	return Message{
		Topic:   topic,
		Event:   "phx_leave",
		Payload: json.RawMessage(`{}`),
		Ref:     ref,
		JoinRef: joinRef,
	}
}

// BackoffDelay returns an equal-jitter exponential backoff: half the capped
// exponential delay plus up to half again from randFloat (in [0,1)).
// attempt 0 is the first retry. Pure given randFloat, so tests are exact.
func BackoffDelay(attempt int, base, max time.Duration, randFloat func() float64) time.Duration {
	if base <= 0 {
		base = time.Second
	}
	if max < base {
		max = base
	}
	if attempt < 0 {
		attempt = 0
	}
	exp := base
	for range attempt {
		if exp >= max {
			break
		}
		exp *= 2
		if exp > max {
			exp = max
		}
	}
	r := 0.0
	if randFloat != nil {
		r = randFloat()
		if r < 0 {
			r = 0
		} else if r >= 1 {
			r = 0.999
		}
	}
	return exp/2 + time.Duration(float64(exp/2)*r)
}

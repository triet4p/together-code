// Package config loads and validates daemon configuration.
//
// Precedence, from lowest to highest: built-in defaults, JSON config
// file, environment variables, explicit caller overrides (command-line
// flags in the daemon entry point). The daemon's global credential
// store (~/.together-code/credentials.json, moved by TC_HOME)
// additionally fills any Supabase field left empty by the config file
// and the environment: per-field, a non-empty TC_SUPABASE_* value
// overrides the store, and the store fills the gaps. The scoped
// access token is selected per workspace_id from the store. Secret
// values are accepted from a file or the environment only; they are
// never accepted from flags, never echoed in errors, and callers must
// not log them.
package config

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"togethercode/daemon/internal/credentials"
	"togethercode/daemon/internal/identity"
)

// Environment variable names read by Load.
const (
	EnvConfigFile          = "TC_DAEMON_CONFIG"
	EnvHome                = "TC_HOME"
	EnvWorkspaceDir        = "TC_WORKSPACE_DIR"
	EnvSupabaseURL         = "TC_SUPABASE_URL"
	EnvSupabaseAPIKey      = "TC_SUPABASE_API_KEY"
	EnvSupabaseAccessToken = "TC_SUPABASE_ACCESS_TOKEN"
	EnvListenAddr          = "TC_DAEMON_LISTEN_ADDR"
	EnvTokenPath           = "TC_DAEMON_TOKEN_PATH"
	EnvPollInterval        = "TC_DAEMON_POLL_INTERVAL"
	EnvHeartbeatInterval   = "TC_DAEMON_HEARTBEAT_INTERVAL"
	EnvBackoffMin          = "TC_DAEMON_RECONNECT_BACKOFF_MIN"
	EnvBackoffMax          = "TC_DAEMON_RECONNECT_BACKOFF_MAX"
	EnvShutdownTimeout     = "TC_DAEMON_SHUTDOWN_TIMEOUT"
	EnvLongPollTimeout     = "TC_DAEMON_LONG_POLL_TIMEOUT"
	EnvFallbackActive      = "TC_DAEMON_FALLBACK_ACTIVE_INTERVAL"
	EnvFallbackBackoffMax  = "TC_DAEMON_FALLBACK_BACKOFF_MAX"
)

// Defaults applied when neither file, environment, nor overrides set a value.
const (
	DefaultListenAddr      = "127.0.0.1:18765"
	DefaultPollInterval    = 20 * time.Second
	DefaultHeartbeat       = 15 * time.Second
	DefaultBackoffMin      = 1 * time.Second
	DefaultBackoffMax      = 30 * time.Second
	DefaultShutdownTimeout = 10 * time.Second
	DefaultLongPollTimeout = 25 * time.Second
	// The sparse fallback cadence is contractually 15–30s; the default
	// PollInterval of 20s sits inside that range. The active cadence
	// applies while Realtime is degraded or down.
	DefaultFallbackActive     = 5 * time.Second
	DefaultFallbackBackoffMax = 5 * time.Minute
	MinSparsePollInterval     = 15 * time.Second
	MaxSparsePollInterval     = 30 * time.Second
	MinFallbackActiveInterval = time.Second
)

// Config is the validated daemon configuration.
type Config struct {
	WorkspaceDir string
	// SupabaseURL is the validated data-API base in canonical host
	// form (scheme://host, no path). Config input may spell the
	// same base as host, host/, host/rest/v1, or host/rest/v1/;
	// Load normalizes all four to this form. The PostgREST client
	// appends /rest/v1 itself, and Realtime WS derivation replaces
	// the path, so neither downstream surface sees the suffix.
	SupabaseURL         string
	SupabaseAPIKey      string
	SupabaseAccessToken string
	// HomeDir is the daemon global home holding credentials.json.
	HomeDir             string
	ListenAddr          string
	TokenPath           string
	PollInterval        time.Duration
	HeartbeatInterval   time.Duration
	ReconnectBackoffMin time.Duration
	ReconnectBackoffMax time.Duration
	ShutdownTimeout     time.Duration
	LongPollTimeout     time.Duration
	FallbackActive      time.Duration
	FallbackBackoffMax  time.Duration
}

// StateDir returns the per-workspace runtime state directory holding the
// workspace identity, the single-instance lock, and the local token file.
func (c Config) StateDir() string {
	return filepath.Join(c.WorkspaceDir, ".tmp", "daemon")
}

// IdentityPath returns the stable workspace identity file path.
func (c Config) IdentityPath() string {
	return filepath.Join(c.StateDir(), "workspace-id")
}

// LockDir returns the single-instance lock directory path.
func (c Config) LockDir() string {
	return filepath.Join(c.StateDir(), "instance.lock")
}

// CredentialsPath returns the global credential store path for this
// config's home directory.
func (c Config) CredentialsPath() string {
	if c.HomeDir == "" {
		return ""
	}
	return credentials.Path(c.HomeDir)
}

// Overrides carries caller-provided values with the highest precedence.
// Only non-secret fields may be supplied here.
type Overrides struct {
	WorkspaceDir string
	ListenAddr   string
}

// Options controls Load. Nil fields fall back to os.LookupEnv.
type Options struct {
	// ConfigFile is the explicit JSON config file path. When empty,
	// TC_DAEMON_CONFIG is consulted; when that is also empty, no file
	// is read.
	ConfigFile string
	// LookupEnv resolves environment variables; nil means os.LookupEnv.
	LookupEnv func(string) (string, bool)
	// HomeDir is the explicit daemon home directory. When empty,
	// TC_HOME is consulted, then <user home>/.together-code.
	HomeDir string
	// Overrides holds the highest-precedence non-secret values.
	Overrides Overrides
}

type fileConfig struct {
	WorkspaceDir        *string `json:"workspace_dir"`
	SupabaseURL         *string `json:"supabase_url"`
	SupabaseAPIKey      *string `json:"supabase_api_key"`
	SupabaseAccessToken *string `json:"supabase_access_token"`
	ListenAddr          *string `json:"listen_addr"`
	TokenPath           *string `json:"token_path"`
	PollInterval        *string `json:"poll_interval"`
	HeartbeatInterval   *string `json:"heartbeat_interval"`
	ReconnectBackoffMin *string `json:"reconnect_backoff_min"`
	ReconnectBackoffMax *string `json:"reconnect_backoff_max"`
	ShutdownTimeout     *string `json:"shutdown_timeout"`
	LongPollTimeout     *string `json:"long_poll_timeout"`
	FallbackActive      *string `json:"fallback_active_interval"`
	FallbackBackoffMax  *string `json:"fallback_backoff_max"`
}

// Load builds a validated Config from defaults, file, environment, and
// overrides. Errors name the offending field and never contain secret
// values.
func Load(ctx context.Context, opts Options) (Config, error) {
	if err := ctx.Err(); err != nil {
		return Config{}, fmt.Errorf("config: %w", err)
	}
	lookup := opts.LookupEnv
	if lookup == nil {
		lookup = os.LookupEnv
	}
	cfg := Config{
		ListenAddr:          DefaultListenAddr,
		PollInterval:        DefaultPollInterval,
		HeartbeatInterval:   DefaultHeartbeat,
		ReconnectBackoffMin: DefaultBackoffMin,
		ReconnectBackoffMax: DefaultBackoffMax,
		ShutdownTimeout:     DefaultShutdownTimeout,
		LongPollTimeout:     DefaultLongPollTimeout,
		FallbackActive:      DefaultFallbackActive,
		FallbackBackoffMax:  DefaultFallbackBackoffMax,
	}

	filePath := opts.ConfigFile
	if filePath == "" {
		if v, ok := lookup(EnvConfigFile); ok && strings.TrimSpace(v) != "" {
			filePath = strings.TrimSpace(v)
		}
	}
	if filePath != "" {
		if err := ctx.Err(); err != nil {
			return Config{}, fmt.Errorf("config: %w", err)
		}
		if err := loadFile(filePath, &cfg); err != nil {
			return Config{}, err
		}
	}
	if err := applyEnv(lookup, &cfg); err != nil {
		return Config{}, err
	}
	if opts.Overrides.WorkspaceDir != "" {
		cfg.WorkspaceDir = opts.Overrides.WorkspaceDir
	}
	if opts.Overrides.ListenAddr != "" {
		cfg.ListenAddr = opts.Overrides.ListenAddr
	}
	home, err := credentials.ResolveHome(opts.HomeDir, lookup)
	if err != nil {
		return Config{}, err
	}
	cfg.HomeDir = home
	// The global credential store fills per-field gaps only: values
	// already set (notably a non-empty TC_SUPABASE_* environment
	// value) are never replaced.
	if err := applyGlobalCredentials(&cfg); err != nil {
		return Config{}, err
	}
	if err := cfg.validate(ctx); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

func loadFile(path string, cfg *Config) error {
	f, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("config: open config file: %w", err)
	}
	defer func() { _ = f.Close() }()
	var fc fileConfig
	dec := json.NewDecoder(f)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&fc); err != nil {
		return fmt.Errorf("config: parse config file: %w", err)
	}
	if fc.WorkspaceDir != nil {
		cfg.WorkspaceDir = *fc.WorkspaceDir
	}
	if fc.SupabaseURL != nil {
		cfg.SupabaseURL = *fc.SupabaseURL
	}
	if fc.SupabaseAPIKey != nil {
		cfg.SupabaseAPIKey = *fc.SupabaseAPIKey
	}
	if fc.SupabaseAccessToken != nil {
		cfg.SupabaseAccessToken = *fc.SupabaseAccessToken
	}
	if fc.ListenAddr != nil {
		cfg.ListenAddr = *fc.ListenAddr
	}
	if fc.TokenPath != nil {
		cfg.TokenPath = *fc.TokenPath
	}
	for _, d := range []struct {
		name string
		raw  *string
		dst  *time.Duration
	}{
		{"poll_interval", fc.PollInterval, &cfg.PollInterval},
		{"heartbeat_interval", fc.HeartbeatInterval, &cfg.HeartbeatInterval},
		{"reconnect_backoff_min", fc.ReconnectBackoffMin, &cfg.ReconnectBackoffMin},
		{"reconnect_backoff_max", fc.ReconnectBackoffMax, &cfg.ReconnectBackoffMax},
		{"shutdown_timeout", fc.ShutdownTimeout, &cfg.ShutdownTimeout},
		{"long_poll_timeout", fc.LongPollTimeout, &cfg.LongPollTimeout},
		{"fallback_active_interval", fc.FallbackActive, &cfg.FallbackActive},
		{"fallback_backoff_max", fc.FallbackBackoffMax, &cfg.FallbackBackoffMax},
	} {
		if d.raw == nil {
			continue
		}
		v, err := time.ParseDuration(strings.TrimSpace(*d.raw))
		if err != nil {
			return fmt.Errorf("config: %s is not a valid duration: %w", d.name, err)
		}
		*d.dst = v
	}
	return nil
}

// applyGlobalCredentials fills any empty Supabase field from the
// daemon's global credential store (credentials.json in HomeDir): the
// URL and publishable API key directly, and the scoped access token
// from the entry for this workspace's id. A missing store is not an
// error here — validation reports the missing field afterwards. A
// present but unreadable or malformed store is a startup error naming
// the file; values are never echoed.
func applyGlobalCredentials(cfg *Config) error {
	store, present, err := credentials.Load(credentials.Path(cfg.HomeDir))
	if err != nil {
		return err
	}
	if !present {
		return nil
	}
	for _, p := range []struct{ src, dst *string }{
		{&store.SupabaseURL, &cfg.SupabaseURL},
		{&store.SupabaseAPIKey, &cfg.SupabaseAPIKey},
	} {
		if strings.TrimSpace(*p.dst) == "" && strings.TrimSpace(*p.src) != "" {
			*p.dst = strings.TrimSpace(*p.src)
		}
	}
	if strings.TrimSpace(cfg.SupabaseAccessToken) == "" {
		if id := existingWorkspaceID(cfg.WorkspaceDir); id != "" {
			if tok := store.TokenFor(id); strings.TrimSpace(tok) != "" {
				cfg.SupabaseAccessToken = strings.TrimSpace(tok)
			}
		}
	}
	return nil
}

// existingWorkspaceID returns the workspace id already recorded in
// the workspace state directory, or "" when there is none (first
// start) or it is not a well-formed id. A corrupt identity file is
// left for the identity step in the daemon entry point to surface;
// it never selects a token here.
func existingWorkspaceID(workspaceDir string) string {
	ws := strings.TrimSpace(workspaceDir)
	if ws == "" {
		ws = "."
	}
	abs, err := filepath.Abs(ws)
	if err != nil {
		return ""
	}
	stateDir := Config{WorkspaceDir: abs}.StateDir()
	data, err := os.ReadFile(identity.FilePath(stateDir))
	if err != nil {
		return ""
	}
	id := strings.TrimSpace(string(data))
	if !identity.Valid(id) {
		return ""
	}
	return id
}

func applyEnv(lookup func(string) (string, bool), cfg *Config) error {
	str := func(env string, dst *string) {
		if v, ok := lookup(env); ok {
			*dst = v
		}
	}
	// Upstream credentials: only a non-empty environment value
	// overrides the config file or fills over the credential file;
	// an empty or whitespace-only value leaves the field to the
	// credential file (or fails validation when absent everywhere).
	supStr := func(env string, dst *string) {
		if v, ok := lookup(env); ok && strings.TrimSpace(v) != "" {
			*dst = v
		}
	}
	str(EnvWorkspaceDir, &cfg.WorkspaceDir)
	supStr(EnvSupabaseURL, &cfg.SupabaseURL)
	supStr(EnvSupabaseAPIKey, &cfg.SupabaseAPIKey)
	supStr(EnvSupabaseAccessToken, &cfg.SupabaseAccessToken)
	str(EnvListenAddr, &cfg.ListenAddr)
	str(EnvTokenPath, &cfg.TokenPath)
	durs := []struct {
		env  string
		name string
		dst  *time.Duration
	}{
		{EnvPollInterval, "poll_interval", &cfg.PollInterval},
		{EnvHeartbeatInterval, "heartbeat_interval", &cfg.HeartbeatInterval},
		{EnvBackoffMin, "reconnect_backoff_min", &cfg.ReconnectBackoffMin},
		{EnvBackoffMax, "reconnect_backoff_max", &cfg.ReconnectBackoffMax},
		{EnvShutdownTimeout, "shutdown_timeout", &cfg.ShutdownTimeout},
		{EnvLongPollTimeout, "long_poll_timeout", &cfg.LongPollTimeout},
		{EnvFallbackActive, "fallback_active_interval", &cfg.FallbackActive},
		{EnvFallbackBackoffMax, "fallback_backoff_max", &cfg.FallbackBackoffMax},
	}
	for _, d := range durs {
		v, ok := lookup(d.env)
		if !ok {
			continue
		}
		parsed, err := time.ParseDuration(strings.TrimSpace(v))
		if err != nil {
			return fmt.Errorf("config: %s is not a valid duration: %w", d.name, err)
		}
		*d.dst = parsed
	}
	return nil
}

var errInvalid = errors.New("invalid value")

func (c *Config) validate(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return fmt.Errorf("config: %w", err)
	}
	c.WorkspaceDir = strings.TrimSpace(c.WorkspaceDir)
	if c.WorkspaceDir == "" {
		c.WorkspaceDir = "."
	}
	abs, err := filepath.Abs(c.WorkspaceDir)
	if err != nil {
		return fmt.Errorf("config: workspace_dir: %w", err)
	}
	c.WorkspaceDir = abs
	info, err := os.Stat(c.WorkspaceDir)
	if err != nil {
		return fmt.Errorf("config: workspace_dir: %w", err)
	}
	if !info.IsDir() {
		return fmt.Errorf("config: workspace_dir is not a directory: %w", errInvalid)
	}

	c.SupabaseURL = strings.TrimSpace(c.SupabaseURL)
	if c.SupabaseURL == "" {
		return fmt.Errorf("config: supabase_url is required: %w", errInvalid)
	}
	u, err := url.Parse(c.SupabaseURL)
	if err != nil {
		return fmt.Errorf("config: supabase_url is not a valid URL: %w", errInvalid)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return fmt.Errorf("config: supabase_url must use http or https: %w", errInvalid)
	}
	if u.Host == "" {
		return fmt.Errorf("config: supabase_url must include a host: %w", errInvalid)
	}
	if u.User != nil {
		// Userinfo can embed credentials; reject without echoing it.
		return fmt.Errorf("config: supabase_url must not contain userinfo: %w", errInvalid)
	}
	if u.Fragment != "" {
		return fmt.Errorf("config: supabase_url must not contain a fragment: %w", errInvalid)
	}
	if u.RawQuery != "" || u.ForceQuery {
		return fmt.Errorf("config: supabase_url must not contain a query: %w", errInvalid)
	}
	switch u.Path {
	case "", "/", "/rest/v1", "/rest/v1/":
	default:
		return fmt.Errorf("config: supabase_url path must be the host base or /rest/v1: %w", errInvalid)
	}
	c.SupabaseURL = u.Scheme + "://" + u.Host

	c.SupabaseAPIKey = strings.TrimSpace(c.SupabaseAPIKey)
	if c.SupabaseAPIKey == "" {
		return fmt.Errorf("config: supabase_api_key is required: %w", errInvalid)
	}
	c.SupabaseAccessToken = strings.TrimSpace(c.SupabaseAccessToken)

	c.ListenAddr = strings.TrimSpace(c.ListenAddr)
	if c.ListenAddr == "" {
		return fmt.Errorf("config: listen_addr is required: %w", errInvalid)
	}
	host, port, err := net.SplitHostPort(c.ListenAddr)
	if err != nil {
		return fmt.Errorf("config: listen_addr must be host:port: %w", errInvalid)
	}
	ip := net.ParseIP(host)
	if ip == nil || !ip.IsLoopback() {
		return fmt.Errorf("config: listen_addr must be a loopback address: %w", errInvalid)
	}
	p, err := net.LookupPort("tcp", port)
	if err != nil || p < 0 || p > 65535 {
		return fmt.Errorf("config: listen_addr has an invalid port: %w", errInvalid)
	}

	for _, d := range []struct {
		name string
		v    time.Duration
	}{
		{"poll_interval", c.PollInterval},
		{"heartbeat_interval", c.HeartbeatInterval},
		{"reconnect_backoff_min", c.ReconnectBackoffMin},
		{"reconnect_backoff_max", c.ReconnectBackoffMax},
		{"shutdown_timeout", c.ShutdownTimeout},
		{"long_poll_timeout", c.LongPollTimeout},
		{"fallback_active_interval", c.FallbackActive},
		{"fallback_backoff_max", c.FallbackBackoffMax},
	} {
		if d.v <= 0 {
			return fmt.Errorf("config: %s must be positive: %w", d.name, errInvalid)
		}
	}
	if c.ReconnectBackoffMax < c.ReconnectBackoffMin {
		return fmt.Errorf("config: reconnect_backoff_max must be >= reconnect_backoff_min: %w", errInvalid)
	}
	if c.PollInterval < MinSparsePollInterval || c.PollInterval > MaxSparsePollInterval {
		return fmt.Errorf("config: poll_interval %s must be between %s and %s (sparse fallback cadence): %w", c.PollInterval, MinSparsePollInterval, MaxSparsePollInterval, errInvalid)
	}
	if c.FallbackActive < MinFallbackActiveInterval {
		return fmt.Errorf("config: fallback_active_interval %s below minimum %s: %w", c.FallbackActive, MinFallbackActiveInterval, errInvalid)
	}
	if c.FallbackActive >= c.PollInterval {
		return fmt.Errorf("config: fallback_active_interval %s must be below poll_interval %s: %w", c.FallbackActive, c.PollInterval, errInvalid)
	}
	if c.FallbackBackoffMax < c.FallbackActive {
		return fmt.Errorf("config: fallback_backoff_max %s below fallback_active_interval %s: %w", c.FallbackBackoffMax, c.FallbackActive, errInvalid)
	}

	c.TokenPath = strings.TrimSpace(c.TokenPath)
	if c.TokenPath == "" {
		c.TokenPath = filepath.Join(c.StateDir(), "token")
	} else if !filepath.IsAbs(c.TokenPath) {
		c.TokenPath = filepath.Join(c.WorkspaceDir, c.TokenPath)
	}
	if absToken, err := filepath.Abs(c.TokenPath); err == nil {
		c.TokenPath = absToken
	}
	return nil
}

// Package transport is the extension-facing loopback HTTP transport.
//
// It binds a literal loopback address only, requires the daemon token
// (constant-time bearer comparison) on every endpoint, and routes
// external messages from the delivery queue to the one registered
// main session by long-poll. Discovery for the extension is a JSON
// file next to the token file naming the listen address and the token
// file location; the token value itself never appears in it or in any
// log record produced here.
package transport

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"togethercode/daemon/internal/delivery"
	"togethercode/daemon/internal/proxy"
)

// DefaultPollTimeout is the long-poll hold applied when Config leaves
// it zero.
const DefaultPollTimeout = 25 * time.Second

// pollTick is how often a waiting long-poll re-checks the queue for a
// newly enqueued message.
const pollTick = 20 * time.Millisecond

// maxRequestBody bounds every JSON request body on this transport.
const maxRequestBody = 64 << 10

var errInvalidConfig = errors.New("transport: invalid config")

// AckPersister persists a queue ack beyond process memory. It is
// optional: with none configured, acks stay queue-local.
type AckPersister interface {
	PersistAck(ctx context.Context, item delivery.Item) error
}

// Config configures a Server. Token and Queue are required.
type Config struct {
	// Token is the daemon loopback token every endpoint requires.
	Token string
	// Queue supplies pending external messages in seq order.
	Queue *delivery.Queue
	// PollTimeout is the long-poll hold; default DefaultPollTimeout.
	// A per-request timeout may shorten (never lengthen) the hold.
	PollTimeout time.Duration
	// Health, when set, serves GET /health behind token auth; when
	// nil a minimal ok payload is served instead.
	Health http.Handler
	// AckPersister, when set, is invoked before the queue ack lands.
	AckPersister AckPersister
	// Proxy, when set, mounts the domain proxy endpoints (agent and
	// task operations, workspace/plan/inbox reads) behind the same
	// token auth. When nil those routes are absent (404).
	Proxy *proxy.Service
	// DiscoveryPath, when set, receives the endpoint discovery JSON
	// once listening; TokenPath and WorkspaceID are recorded in it.
	DiscoveryPath string
	TokenPath     string
	WorkspaceID   string
	Logger        *slog.Logger
}

// Discovery is the on-disk contract the extension reads to find this
// transport. It deliberately carries no secret: TokenFile names where
// the token lives and the extension reads it from there.
type Discovery struct {
	ListenAddr  string `json:"listen_addr"`
	BaseURL     string `json:"base_url"`
	TokenFile   string `json:"token_file,omitempty"`
	WorkspaceID string `json:"workspace_id,omitempty"`
}

// Server is the loopback transport. Use Handler for tests that mount
// it on an httptest server, or Serve on a listener from Listen.
type Server struct {
	token       string
	queue       *delivery.Queue
	pollTimeout time.Duration
	health      http.Handler
	persister   AckPersister
	proxySvc    *proxy.Service
	discovery   string
	tokenPath   string
	workspaceID string
	logger      *slog.Logger

	sessions *Sessions

	ctx    context.Context
	cancel context.CancelFunc

	mu       sync.Mutex
	httpSrv  *http.Server
	listenAt string
}

// New validates cfg and returns a Server.
func New(cfg Config) (*Server, error) {
	token := strings.TrimSpace(cfg.Token)
	if token == "" {
		return nil, fmt.Errorf("transport: token is required: %w", errInvalidConfig)
	}
	if cfg.Queue == nil {
		return nil, fmt.Errorf("transport: queue is required: %w", errInvalidConfig)
	}
	timeout := cfg.PollTimeout
	if timeout == 0 {
		timeout = DefaultPollTimeout
	}
	if timeout < 0 {
		return nil, fmt.Errorf("transport: poll_timeout must not be negative: %w", errInvalidConfig)
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &Server{
		token:       token,
		queue:       cfg.Queue,
		pollTimeout: timeout,
		health:      cfg.Health,
		persister:   cfg.AckPersister,
		proxySvc:    cfg.Proxy,
		discovery:   strings.TrimSpace(cfg.DiscoveryPath),
		tokenPath:   strings.TrimSpace(cfg.TokenPath),
		workspaceID: strings.TrimSpace(cfg.WorkspaceID),
		logger:      logger,
		sessions:    NewSessions(),
		ctx:         ctx,
		cancel:      cancel,
	}
	s.httpSrv = &http.Server{
		Handler:           s.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
	}
	return s, nil
}

// Sessions returns the session registry (registration also happens
// over HTTP; this accessor exists for wiring and tests).
func (s *Server) Sessions() *Sessions { return s.sessions }

// PollTimeout returns the configured long-poll hold.
func (s *Server) PollTimeout() time.Duration { return s.pollTimeout }

// ValidateListenAddr reports whether addr is a host:port on a literal
// loopback IP. Hostnames, wildcards, and non-loopback addresses are
// refused: this transport must never be reachable off-host.
func ValidateListenAddr(addr string) error {
	host, port, err := net.SplitHostPort(strings.TrimSpace(addr))
	if err != nil {
		return fmt.Errorf("transport: listen_addr must be host:port: %w", errInvalidConfig)
	}
	ip := net.ParseIP(host)
	if ip == nil || !ip.IsLoopback() {
		return fmt.Errorf("transport: listen_addr must be a loopback address: %w", errInvalidConfig)
	}
	p, err := net.LookupPort("tcp", port)
	if err != nil || p < 0 || p > 65535 {
		return fmt.Errorf("transport: listen_addr has an invalid port: %w", errInvalidConfig)
	}
	return nil
}

// Listen binds addr after ValidateListenAddr; the loopback refusal
// happens before any socket is opened.
func Listen(addr string) (net.Listener, error) {
	if err := ValidateListenAddr(addr); err != nil {
		return nil, err
	}
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, fmt.Errorf("transport: listen %s: %w", addr, err)
	}
	return listener, nil
}

// Handler returns the authenticated routing mux: every endpoint,
// health included, requires the token.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.Handle("POST /sessions/register", s.authorize(http.HandlerFunc(s.handleRegister)))
	mux.Handle("POST /sessions/unregister", s.authorize(http.HandlerFunc(s.handleUnregister)))
	mux.Handle("POST /messages/poll", s.authorize(http.HandlerFunc(s.handlePoll)))
	mux.Handle("POST /messages/ack", s.authorize(http.HandlerFunc(s.handleAck)))
	if s.proxySvc != nil {
		mux.Handle("POST /agents/register", s.authorize(http.HandlerFunc(s.handleProxyRegisterAgent)))
		mux.Handle("POST /agents/heartbeat", s.authorize(http.HandlerFunc(s.handleProxyHeartbeatAgent)))
		mux.Handle("POST /agents/shutdown", s.authorize(http.HandlerFunc(s.handleProxyShutdownAgent)))
		mux.Handle("POST /tasks", s.authorize(http.HandlerFunc(s.handleProxyCreateTask)))
		mux.Handle("GET /tasks", s.authorize(http.HandlerFunc(s.handleProxyListTasks)))
		mux.Handle("GET /tasks/{taskID}", s.authorize(http.HandlerFunc(s.handleProxyGetTask)))
		mux.Handle("PATCH /tasks/{taskID}", s.authorize(http.HandlerFunc(s.handleProxyUpdateTask)))
		mux.Handle("POST /tasks/{taskID}/dependencies", s.authorize(http.HandlerFunc(s.handleProxyAddDependency)))
		mux.Handle("GET /tasks/{taskID}/dependencies", s.authorize(http.HandlerFunc(s.handleProxyListDependencies)))
		mux.Handle("GET /workspace", s.authorize(http.HandlerFunc(s.handleProxyGetWorkspace)))
		mux.Handle("GET /plans", s.authorize(http.HandlerFunc(s.handleProxyListPlans)))
		mux.Handle("GET /plans/{planID}", s.authorize(http.HandlerFunc(s.handleProxyGetPlan)))
		mux.Handle("GET /inbox", s.authorize(http.HandlerFunc(s.handleProxyListInbox)))
		mux.Handle("GET /inbox/{inboxID}", s.authorize(http.HandlerFunc(s.handleProxyGetInbox)))
		mux.Handle("POST /questions", s.authorize(http.HandlerFunc(s.handleProxyCreateQuestion)))
		mux.Handle("GET /questions/{questionID}", s.authorize(http.HandlerFunc(s.handleProxyGetQuestion)))
		mux.Handle("POST /questions/{questionID}/wait", s.authorize(http.HandlerFunc(s.handleProxyWaitQuestion)))
	}
	health := s.health
	if health == nil {
		health = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
		})
	}
	mux.Handle("GET /health", s.authorize(health))
	return mux
}

// authorize requires Authorization: Bearer <token> compared in
// constant time. Missing or wrong credentials get the same generic
// 401 with no detail, and no token value is ever logged.
func (s *Server) authorize(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got := bearerToken(r.Header.Get("Authorization"))
		if got == "" || subtle.ConstantTimeCompare([]byte(got), []byte(s.token)) != 1 {
			w.Header().Set("WWW-Authenticate", "Bearer")
			writeError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func bearerToken(header string) string {
	const scheme = "Bearer "
	if len(header) < len(scheme) || !strings.EqualFold(header[:len(scheme)], scheme) {
		return ""
	}
	return strings.TrimSpace(header[len(scheme):])
}

// Serve serves on listener until Shutdown/Close. The listener address
// must be loopback (a listener bound elsewhere is closed and
// refused). When a discovery path is configured, the discovery file is
// written before serving and removed on exit. Serve returns nil after
// a deliberate Shutdown.
func (s *Server) Serve(listener net.Listener) error {
	addr := listener.Addr().String()
	host, _, err := net.SplitHostPort(addr)
	if err != nil || net.ParseIP(host) == nil || !net.ParseIP(host).IsLoopback() {
		_ = listener.Close()
		return fmt.Errorf("transport: listener address %s is not loopback: %w", addr, errInvalidConfig)
	}
	s.mu.Lock()
	s.listenAt = addr
	s.mu.Unlock()
	if s.discovery != "" {
		if err := s.writeDiscovery(addr); err != nil {
			_ = listener.Close()
			return err
		}
		defer s.removeDiscovery()
	}
	err = s.httpSrv.Serve(listener)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

// Shutdown cancels in-flight long-polls (they answer empty) and then
// drains the HTTP server within ctx.
func (s *Server) Shutdown(ctx context.Context) error {
	s.cancel()
	if s.httpSrv == nil {
		return nil
	}
	return s.httpSrv.Shutdown(ctx)
}

// Close cancels in-flight long-polls without draining HTTP; it pairs
// with Handler mounted on a server the caller owns (tests).
func (s *Server) Close() {
	s.cancel()
}

// ListenAddr returns the bound address once Serve is running.
func (s *Server) ListenAddr() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.listenAt
}

// HealthComponents reports operational counters only — never session
// ids, message content, or credentials.
// ProxyService returns the configured domain proxy service, if any.
func (s *Server) ProxyService() *proxy.Service { return s.proxySvc }

func (s *Server) HealthComponents() map[string]string {
	registered, main := s.Sessions().Stats()
	mainState := "none"
	if main {
		mainState = "registered"
	}
	components := map[string]string{
		"transport": fmt.Sprintf("sessions=%d main=%s poll_timeout=%s", registered, mainState, s.pollTimeout.String()),
	}
	if s.proxySvc != nil {
		components["proxy"] = "enabled"
	}
	return components
}

func (s *Server) writeDiscovery(addr string) error {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("transport: discovery listen address: %w", errInvalidConfig)
	}
	disc := Discovery{
		ListenAddr:  addr,
		BaseURL:     "http://" + net.JoinHostPort(host, port),
		TokenFile:   s.tokenPath,
		WorkspaceID: s.workspaceID,
	}
	data, err := json.Marshal(disc)
	if err != nil {
		return fmt.Errorf("transport: marshal discovery: %w", err)
	}
	data = append(data, '\n')
	dir := filepath.Dir(s.discovery)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("transport: discovery dir: %w", err)
	}
	tmp, err := os.CreateTemp(dir, ".endpoint.tmp-*")
	if err != nil {
		return fmt.Errorf("transport: discovery temp: %w", err)
	}
	tmpName := tmp.Name()
	defer func() { _ = os.Remove(tmpName) }()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("transport: discovery chmod: %w", err)
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("transport: discovery write: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("transport: discovery close: %w", err)
	}
	if err := os.Rename(tmpName, s.discovery); err != nil {
		return fmt.Errorf("transport: discovery rename: %w", err)
	}
	return nil
}

func (s *Server) removeDiscovery() {
	if s.discovery != "" {
		_ = os.Remove(s.discovery)
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

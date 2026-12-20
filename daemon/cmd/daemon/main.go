// Command daemon is the per-workspace background process.
//
// It resolves the stable workspace identity, claims the single-instance
// lock, serves the loopback health endpoint, and shuts down gracefully
// on SIGINT/SIGTERM, releasing the lock. A second start for the same
// workspace adopts the running instance by exiting cleanly without
// spawning a duplicate. The `login` subcommand (login.go) instead
// stores upstream credentials in the global credential store and exits.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"syscall"
	"time"

	"togethercode/daemon/internal/config"
	"togethercode/daemon/internal/delivery"
	"togethercode/daemon/internal/fallback"
	"togethercode/daemon/internal/health"
	"togethercode/daemon/internal/heartbeat"
	"togethercode/daemon/internal/identity"
	"togethercode/daemon/internal/instance"
	"togethercode/daemon/internal/logging"
	"togethercode/daemon/internal/postgrest"
	"togethercode/daemon/internal/proxy"
	"togethercode/daemon/internal/realtime"
	"togethercode/daemon/internal/tokenfile"
	"togethercode/daemon/internal/transport"
)

func main() {
	os.Exit(run())
}

func run() int {
	if len(os.Args) > 1 && os.Args[1] == "login" {
		return runLogin(os.Args[2:], os.Stdin, os.Stdout, os.Stderr)
	}
	fs := flag.NewFlagSet("daemon", flag.ContinueOnError)
	configFile := fs.String("config", "", "JSON config file path (overrides TC_DAEMON_CONFIG)")
	workspace := fs.String("workspace", "", "workspace folder (overrides TC_WORKSPACE_DIR)")
	listen := fs.String("listen", "", "loopback listen address (overrides TC_DAEMON_LISTEN_ADDR)")
	showVersion := fs.Bool("version", false, "print Go version and exit")
	if err := fs.Parse(os.Args[1:]); err != nil {
		return 2
	}
	if *showVersion {
		fmt.Fprintln(os.Stdout, runtime.Version())
		return 0
	}
	if fs.NArg() > 0 {
		fmt.Fprintln(os.Stderr, "daemon: unexpected arguments")
		return 2
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	cfg, err := config.Load(ctx, config.Options{
		ConfigFile: *configFile,
		Overrides:  config.Overrides{WorkspaceDir: *workspace, ListenAddr: *listen},
	})
	if err != nil {
		fmt.Fprintln(os.Stderr, "daemon:", err)
		return 1
	}

	logger := logging.New(os.Stderr, slog.LevelInfo, cfg.SupabaseAPIKey, cfg.SupabaseAccessToken)
	startedAt := time.Now().UTC()

	workspaceID, err := identity.Ensure(ctx, cfg.StateDir())
	if err != nil {
		logger.Error("identity resolution failed", "error", err)
		return 1
	}

	lock, err := instance.Acquire(ctx, cfg.LockDir(), instance.Options{
		WorkspaceID: workspaceID,
		ListenAddr:  cfg.ListenAddr,
	})
	if err != nil {
		if errors.Is(err, instance.ErrAlreadyRunning) {
			logger.Info("daemon already running for workspace; adopting existing instance",
				"workspace_id", workspaceID, "listen_addr", cfg.ListenAddr)
			return 0
		}
		logger.Error("single-instance lock acquisition failed", "error", err)
		return 1
	}
	defer func() {
		releaseCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if rerr := lock.Release(releaseCtx); rerr != nil {
			logger.Error("lock release failed", "error", rerr)
		}
	}()

	// The local API token is ensured before serving; its value joins the
	// redactor so it can never reach a log record.
	token, err := tokenfile.Ensure(ctx, cfg.TokenPath)
	if err != nil {
		logger.Error("token file ensure failed", "error", err)
		return 1
	}
	logger = logging.New(os.Stderr, slog.LevelInfo, cfg.SupabaseAPIKey, cfg.SupabaseAccessToken, token)

	// Delivery queue state and the liveness writer are constructed
	// here; the queue's health counters ride the health endpoint. The
	// realtime subscriber drains into the queue below, and the
	// loopback transport serves queued messages to the extension.
	deliveryQueue, err := delivery.New(delivery.Config{})
	if err != nil {
		logger.Error("delivery queue init failed", "error", err)
		return 1
	}
	pgClient, err := postgrest.New(postgrest.Config{
		BaseURL:     cfg.SupabaseURL,
		APIKey:      cfg.SupabaseAPIKey,
		AccessToken: cfg.SupabaseAccessToken,
		Logger:      logger,
		Redactor:    logging.NewRedactor(cfg.SupabaseAPIKey, cfg.SupabaseAccessToken, token),
	})
	if err != nil {
		logger.Error("postgrest client init failed", "error", err)
		return 1
	}
	// Domain proxy operations (agent/task/inbox) for the extension,
	// backed by the same PostgREST client and bound to this
	// daemon's single workspace.
	proxyService, err := proxy.New(proxy.Config{
		Store:       pgClient,
		WorkspaceID: workspaceID,
		Logger:      logger,
	})
	if err != nil {
		logger.Error("proxy service init failed", "error", err)
		return 1
	}
	// The workspace registry display name defaults to the workspace
	// folder name; routing always keys on the stable workspace_id.
	heartbeatScheduler, err := heartbeat.New(heartbeat.Config{
		Writer:      pgClient,
		WorkspaceID: workspaceID,
		DisplayName: filepath.Base(cfg.WorkspaceDir),
		Interval:    cfg.HeartbeatInterval,
		Logger:      logger,
	})
	if err != nil {
		logger.Error("heartbeat scheduler init failed", "error", err)
		return 1
	}

	// The realtime heartbeat must respect the protocol maximum; an
	// out-of-range configured interval falls back to the subscriber
	// default rather than failing startup.
	realtimeHeartbeat := cfg.HeartbeatInterval
	if realtimeHeartbeat <= 0 || realtimeHeartbeat > realtime.MaxHeartbeatInterval {
		realtimeHeartbeat = 0
	}
	realtimeClient, err := realtime.New(realtime.Config{
		SupabaseURL:         cfg.SupabaseURL,
		APIKey:              cfg.SupabaseAPIKey,
		AccessToken:         cfg.SupabaseAccessToken,
		WorkspaceID:         workspaceID,
		HeartbeatInterval:   realtimeHeartbeat,
		ReconnectBackoffMin: cfg.ReconnectBackoffMin,
		ReconnectBackoffMax: cfg.ReconnectBackoffMax,
		Logger:              logger,
	})
	if err != nil {
		logger.Error("realtime client init failed", "error", err)
		return 1
	}

	// Sparse PostgREST reconciliation: feeds the same delivery queue
	// and question waiters as Realtime, switches cadence on the
	// subscriber's connection state, and wakes immediately on the
	// subscriber's reconcile signal. Cursors persist in the state
	// directory so a restart resumes without loss or replay.
	fallbackPoller, err := fallback.New(fallback.Config{
		Fetcher:        pgClient,
		Queue:          deliveryQueue,
		WorkspaceID:    workspaceID,
		CursorPath:     filepath.Join(cfg.StateDir(), "fallback-cursor.json"),
		SparseInterval: cfg.PollInterval,
		ActiveInterval: cfg.FallbackActive,
		BackoffMax:     cfg.FallbackBackoffMax,
		StateFunc: func() string {
			return realtimeClient.Status().State
		},
		Reconcile: realtimeClient.ReconcileRequired(),
		Notifier:  proxyService,
		Logger:    logger,
	})
	if err != nil {
		logger.Error("fallback poller init failed", "error", err)
		return 1
	}

	listener, err := transport.Listen(cfg.ListenAddr)
	if err != nil {
		if isAddrInUse(err) {
			logger.Info("listen address already in use; another instance is serving",
				"workspace_id", workspaceID, "listen_addr", cfg.ListenAddr)
			return 0
		}
		logger.Error("listen failed", "error", err)
		return 1
	}
	var transportServer *transport.Server
	state := health.State{
		PID:         os.Getpid(),
		WorkspaceID: workspaceID,
		StartedAt:   startedAt,
		ListenAddr:  listener.Addr().String(),
		Components: map[string]string{
			"config":        "ok",
			"identity":      "ok",
			"instance_lock": "ok",
			"http":          "ok",
		},
		ComponentsFunc: func() map[string]string {
			components := make(map[string]string)
			for k, v := range deliveryQueue.HealthComponents() {
				components[k] = v
			}
			for k, v := range heartbeatScheduler.HealthComponents() {
				components[k] = v
			}
			components["realtime"] = realtimeClient.Status().State
			for k, v := range fallbackPoller.HealthComponents() {
				components[k] = v
			}
			if transportServer != nil {
				for k, v := range transportServer.HealthComponents() {
					components[k] = v
				}
			}
			return components
		},
	}
	transportServer, err = transport.New(transport.Config{
		Token:         token,
		Queue:         deliveryQueue,
		PollTimeout:   cfg.LongPollTimeout,
		Health:        health.Handler(state),
		AckPersister:  pgClient,
		Proxy:         proxyService,
		DiscoveryPath: filepath.Join(cfg.StateDir(), "endpoint.json"),
		TokenPath:     cfg.TokenPath,
		WorkspaceID:   workspaceID,
		Logger:        logger,
	})
	if err != nil {
		logger.Error("loopback transport init failed", "error", err)
		return 1
	}
	logger.Info("daemon started",
		"pid", os.Getpid(),
		"workspace_id", workspaceID,
		"listen_addr", listener.Addr().String(),
		"poll_interval", cfg.PollInterval.String(),
		"heartbeat_interval", cfg.HeartbeatInterval.String(),
		"long_poll_timeout", cfg.LongPollTimeout.String(),
		"fallback_sparse_interval", cfg.PollInterval.String(),
		"fallback_active_interval", cfg.FallbackActive.String(),
	)

	serverErr := make(chan error, 1)
	go func() {
		serverErr <- transportServer.Serve(listener)
	}()

	heartbeatDone := make(chan error, 1)
	go func() {
		heartbeatDone <- heartbeatScheduler.Run(ctx)
	}()

	realtimeDone := make(chan error, 1)
	go func() {
		realtimeDone <- realtimeClient.Run(ctx)
	}()

	fallbackDone := make(chan error, 1)
	go func() {
		fallbackDone <- fallbackPoller.Run(ctx)
	}()

	// Fan realtime changes out to both consumers: the delivery
	// queue (external messages) and the proxy service's question
	// waiters (blocking ask wake-ups). The fan-out never blocks
	// the subscriber: question notification is non-blocking and
	// the queue channel is buffered.
	queueEvents := make(chan realtime.ChangeEvent, realtime.DefaultDispatchBuffer)
	fanoutDone := make(chan struct{})
	go func() {
		defer close(queueEvents)
		defer close(fanoutDone)
		for {
			select {
			case <-ctx.Done():
				return
			case ev := <-realtimeClient.Events():
				proxyService.NotifyQuestionChange(ev)
				select {
				case queueEvents <- ev:
				case <-ctx.Done():
					return
				}
			}
		}
	}()

	consumeDone := make(chan error, 1)
	go func() {
		consumeDone <- deliveryQueue.Consume(ctx, queueEvents, realtimeClient.ReconcileRequired(), fallbackPoller.Trigger, logger)
	}()

	select {
	case <-ctx.Done():
		logger.Info("shutdown signal received")
		shutdownWriteCtx, writeCancel := context.WithTimeout(context.Background(), 5*time.Second)
		if err := heartbeatScheduler.Shutdown(shutdownWriteCtx); err != nil {
			logger.Error("heartbeat shutdown write failed", "error", err)
		}
		writeCancel()
		<-heartbeatDone
		if consumeErr := <-consumeDone; consumeErr != nil && !errors.Is(consumeErr, context.Canceled) {
			logger.Error("delivery consume ended with error", "error", consumeErr)
		}
		<-realtimeDone
		<-fanoutDone
		if fbErr := <-fallbackDone; fbErr != nil && !errors.Is(fbErr, context.Canceled) {
			logger.Error("fallback poller ended with error", "error", fbErr)
		}
	case serveErr := <-serverErr:
		if serveErr != nil {
			logger.Error("http server failed", "error", serveErr)
			return 1
		}
		return 0
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
	defer cancel()
	if err := transportServer.Shutdown(shutdownCtx); err != nil {
		logger.Error("graceful shutdown failed", "error", err)
		return 1
	}
	<-serverErr
	logger.Info("daemon stopped cleanly", "workspace_id", workspaceID)
	return 0
}

func isAddrInUse(err error) bool {
	return errors.Is(err, syscall.EADDRINUSE)
}

// Command daemon is the per-workspace background process.
//
// It resolves the stable workspace identity, claims the single-instance
// lock, serves the loopback health endpoint, and shuts down gracefully
// on SIGINT/SIGTERM, releasing the lock. A second start for the same
// workspace adopts the running instance by exiting cleanly without
// spawning a duplicate.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"runtime"
	"syscall"
	"time"

	"togethercode/daemon/internal/config"
	"togethercode/daemon/internal/health"
	"togethercode/daemon/internal/identity"
	"togethercode/daemon/internal/instance"
	"togethercode/daemon/internal/logging"
	"togethercode/daemon/internal/tokenfile"
)

func main() {
	os.Exit(run())
}

func run() int {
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

	listener, err := net.Listen("tcp", cfg.ListenAddr)
	if err != nil {
		if isAddrInUse(err) {
			logger.Info("listen address already in use; another instance is serving",
				"workspace_id", workspaceID, "listen_addr", cfg.ListenAddr)
			return 0
		}
		logger.Error("listen failed", "error", err)
		return 1
	}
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
	}
	server := &http.Server{
		Handler:           health.Handler(state),
		ReadHeaderTimeout: 5 * time.Second,
	}
	logger.Info("daemon started",
		"pid", os.Getpid(),
		"workspace_id", workspaceID,
		"listen_addr", listener.Addr().String(),
		"poll_interval", cfg.PollInterval.String(),
		"heartbeat_interval", cfg.HeartbeatInterval.String(),
	)

	serverErr := make(chan error, 1)
	go func() {
		serverErr <- server.Serve(listener)
	}()

	select {
	case <-ctx.Done():
		logger.Info("shutdown signal received")
	case serveErr := <-serverErr:
		if serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			logger.Error("http server failed", "error", serveErr)
			return 1
		}
		return 0
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
	defer cancel()
	if err := server.Shutdown(shutdownCtx); err != nil {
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

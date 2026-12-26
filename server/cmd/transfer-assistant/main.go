package main

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"transdot.local/transfer-assistant/server/internal/bootstrap"
	"transdot.local/transfer-assistant/server/internal/config"
	"transdot.local/transfer-assistant/server/internal/database"
	"transdot.local/transfer-assistant/server/internal/deviceauth"
	"transdot.local/transfer-assistant/server/internal/devices"
	transferfiles "transdot.local/transfer-assistant/server/internal/files"
	"transdot.local/transfer-assistant/server/internal/httpserver"
	serverinstance "transdot.local/transfer-assistant/server/internal/instance"
	"transdot.local/transfer-assistant/server/internal/lantransfer"
	"transdot.local/transfer-assistant/server/internal/messages"
	"transdot.local/transfer-assistant/server/internal/pairing"
	"transdot.local/transfer-assistant/server/internal/realtime"
	"transdot.local/transfer-assistant/server/internal/rebind"
	"transdot.local/transfer-assistant/server/internal/setup"
	"transdot.local/transfer-assistant/server/internal/webui"
)

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))

	cfg, err := config.Load()
	if err != nil {
		logger.Error("invalid configuration", "error", err)
		os.Exit(1)
	}

	db, err := database.Open(cfg.DataDir)
	if err != nil {
		logger.Error("database initialization failed", "error", err)
		os.Exit(1)
	}
	defer db.Close()
	setupService := setup.NewService(db, cfg.OwnerSetupToken)
	instanceService := serverinstance.NewService(db)
	identity, err := instanceService.Get(context.Background())
	if err != nil {
		logger.Error("server identity initialization failed", "error", err)
		os.Exit(1)
	}
	bootstrapService := bootstrap.NewService(db, identity.ID, cfg.PairingTTL)
	authService := deviceauth.NewService(db)
	hub := realtime.NewHub()
	lanBroker := lantransfer.NewBroker(identity.ID)
	pairingService := pairing.NewService(db, cfg.PairingTTL, cfg.MaxBrowserDevices, hub.Publish)
	deviceService := devices.NewService(db, hub.RevokeDevices, hub.Publish)
	rebindService := rebind.NewService(db, identity.ID, identity.Fingerprint, cfg.PairingTTL, hub.RevokeDevices)
	messageService := messages.NewService(db)
	fileService := transferfiles.NewService(db, transferfiles.Config{
		DataDir:          cfg.DataDir,
		MaxFileBytes:     cfg.MaxFileBytes,
		MaxBatchBytes:    cfg.MaxBatchBytes,
		MaxBatchItems:    cfg.MaxBatchItems,
		FilePoolMaxBytes: cfg.FilePoolMaxBytes,
		FileTTL:          cfg.FileTTL,
		FileMessageTTL:   cfg.FileMessageTTL,
		UploadSessionTTL: cfg.UploadSessionTTL,
	}, hub.Publish)

	webHandler, err := webui.NewHandler()
	if err != nil {
		logger.Error("web assets initialization failed", "error", err)
		os.Exit(1)
	}

	server := &http.Server{
		Addr:              cfg.ListenAddress(),
		Handler:           httpserver.NewCompleteWithDeviceManagement(db, setupService, authService, pairingService, bootstrapService, rebindService, deviceService, cfg.MaxBrowserDevices, messageService, fileService, instanceService, cfg.PublicURL, lanBroker, hub, webHandler, logger),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	listener, err := net.Listen("tcp", server.Addr)
	if err != nil {
		logger.Error("server listener failed", "error", err)
		os.Exit(1)
	}
	shutdownContext, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	cleanupDone := make(chan struct{})
	go func() {
		defer close(cleanupDone)
		fileService.RunCleanup(shutdownContext, 5*time.Minute, func(err error) {
			logger.Error("periodic cleanup failed", "error", err)
		})
	}()

	logger.Info("server starting", "address", server.Addr, "data_dir", cfg.DataDir)
	err = serveUntilCancelled(shutdownContext, server, listener, hub)
	stop()
	<-cleanupDone
	if err != nil {
		logger.Error("server stopped unexpectedly", "error", err)
		os.Exit(1)
	}
	logger.Info("server stopped")
}

// Serve returns as soon as Shutdown closes the listener. Keep the database
// open until Shutdown has actually drained active HTTP requests.
func serveUntilCancelled(ctx context.Context, server *http.Server, listener net.Listener, hub *realtime.Hub) error {
	finished := make(chan error, 1)
	go func() { finished <- server.Serve(listener) }()
	select {
	case err := <-finished:
		hub.Close()
		return err
	case <-ctx.Done():
		hub.Close()
		timeout, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := server.Shutdown(timeout); err != nil {
			_ = server.Close()
			return err
		}
		err := <-finished
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}

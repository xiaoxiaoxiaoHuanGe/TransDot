package main

import (
	"context"
	"io"
	"net"
	"net/http"
	"testing"
	"time"

	"transdot.local/transfer-assistant/server/internal/realtime"
)

func TestShutdownWaitsForActiveRequestsAndClosesSubscriptions(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	started := make(chan struct{})
	release := make(chan struct{})
	hub := realtime.NewHub()
	client := hub.Subscribe("browser")
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-release
		_, _ = io.WriteString(w, "saved")
	})}
	defer server.Close()
	finished := make(chan error, 1)
	go func() { finished <- serveUntilCancelled(ctx, server, listener, hub) }()
	response := make(chan string, 1)
	go func() {
		resp, e := http.Get("http://" + listener.Addr().String())
		if e != nil {
			response <- e.Error()
			return
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(resp.Body)
		response <- string(body)
	}()
	select {
	case <-started:
	case <-time.After(10 * time.Second):
		close(release)
		t.Fatal("request did not arrive")
	}
	cancel()
	select {
	case <-client.Shutdown():
	case <-time.After(10 * time.Second):
		close(release)
		t.Fatal("subscriber not signalled")
	}
	select {
	case <-finished:
		close(release)
		t.Fatal("stopped before handler drained")
	default:
	}
	close(release)
	select {
	case result := <-response:
		if result != "saved" {
			t.Fatal(result)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("missing response")
	}
	select {
	case err := <-finished:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("server did not stop")
	}
}

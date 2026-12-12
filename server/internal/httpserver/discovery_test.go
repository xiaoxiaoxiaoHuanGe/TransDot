package httpserver

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"transdot.local/transfer-assistant/server/internal/database"
	"transdot.local/transfer-assistant/server/internal/deviceauth"
	"transdot.local/transfer-assistant/server/internal/lantransfer"
	"transdot.local/transfer-assistant/server/internal/realtime"
)

func TestDiscoveryUsesAuthenticatedDeviceAndOneSocket(t *testing.T) {
	db, err := database.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	insertAuthenticatedDevice(t, db, "phone", deviceauth.AndroidMaster, "token1")
	insertAuthenticatedDevice(t, db, "desktop", deviceauth.WindowsBrowser, "token2")
	hub := realtime.NewHub()
	handler := websocketEndpoint(deviceauth.NewService(db), hub, lantransfer.NewBroker("test"), slog.New(slog.NewTextHandler(io.Discard, nil)))
	server := httptest.NewServer(handler)
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	phone := dialLANSocket(t, ctx, server.URL, http.Header{"Authorization": []string{"Bearer token1"}})
	defer phone.CloseNow()
	cookies := http.Header{"Cookie": []string{browserCookieName + "=token2"}}
	messages := dialLANSocket(t, ctx, server.URL, cookies)
	defer messages.CloseNow()
	pc := dialLANSocket(t, ctx, server.URL, cookies)
	defer pc.CloseNow()
	writeLANSignal(t, ctx, phone, lantransfer.ClientSignal{Type: "lan.ready", Data: json.RawMessage(`{"discovery":true}`)})
	readLANEvent(t, ctx, phone, lantransfer.SignalPeers)
	writeLANSignal(t, ctx, pc, lantransfer.ClientSignal{Type: "lan.ready", Data: json.RawMessage(`{"kind":"desktop","standby":true,"name":"spoof","id":"spoof"}`)})
	list := readLANEvent(t, ctx, phone, lantransfer.SignalPeers)
	data, _ := json.Marshal(list.Data)
	if !containsJSONValue(data, "desktop") || containsJSONValue(data, "spoof") {
		t.Fatalf("unauthenticated discovery info %s", data)
	}
	event := readLANEvent(t, ctx, phone, lantransfer.SignalPeerOnline)
	readLANEvent(t, ctx, pc, lantransfer.SignalPeerOnline)
	writeLANSignal(t, ctx, messages, lantransfer.ClientSignal{Type: "lan.offer", SessionID: eventSessionID(t, event), Data: json.RawMessage(`{"sdp":"fake"}`)})
	readLANEvent(t, ctx, messages, "lan.error")
	writeLANSignal(t, ctx, phone, lantransfer.ClientSignal{Type: "lan.answer", SessionID: eventSessionID(t, event), Data: json.RawMessage(`{"sdp":"answer"}`)})
	readLANEvent(t, ctx, pc, "lan.answer")
}

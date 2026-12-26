package httpserver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"github.com/google/uuid"

	"transdot.local/transfer-assistant/server/internal/deviceauth"
	"transdot.local/transfer-assistant/server/internal/devices"
	"transdot.local/transfer-assistant/server/internal/lantransfer"
	"transdot.local/transfer-assistant/server/internal/messages"
	"transdot.local/transfer-assistant/server/internal/realtime"
)

const websocketReadLimit = 64 * 1024

func websocketEndpoint(
	authService deviceAuthenticator,
	hub *realtime.Hub,
	lanBroker *lantransfer.Broker,
	logger *slog.Logger,
	services ...messageService,
) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		device, ok := authenticateDevice(w, r, authService, logger)
		if !ok {
			return
		}
		connection, err := websocket.Accept(w, r, &websocket.AcceptOptions{
			CompressionMode: websocket.CompressionDisabled,
		})
		if err != nil {
			logger.Warn("accept websocket", "error", err)
			return
		}
		connection.SetReadLimit(websocketReadLimit)

		connectionID := uuid.NewString()
		subscription := hub.SubscribeConnection(device.ID, connectionID)
		defer hub.Unsubscribe(subscription)
		if lanBroker != nil {
			defer func() { publishLANDeliveries(hub, lanBroker.LeaveConnection(device.ID, connectionID)) }()
		}
		readDone := make(chan struct{})
		// Stop the reader before unregistering this socket so a final ready cannot leave a stale peer.
		defer func() { connection.CloseNow(); <-readDone }()
		go readWebsocket(connection, device, hub, lanBroker, readDone, connectionID)
		pingTicker := time.NewTicker(30 * time.Second)
		defer pingTicker.Stop()
		var expires <-chan time.Time
		if device.ExpiresAt != nil {
			timer := time.NewTimer(time.Until(*device.ExpiresAt))
			defer timer.Stop()
			expires = timer.C
		}

		for {
			select {
			case <-expires:
				_ = writeWebsocketEvent(connection, realtime.Event{
					EventID: uuid.NewString(), Type: "device.expired", Timestamp: time.Now().UTC(),
					Data: map[string]string{"id": device.ID},
				})
				_ = connection.Close(websocket.StatusPolicyViolation, "device authorization expired")
				return
			case event := <-subscription.Events():
				if device.ExpiresAt != nil && !time.Now().Before(*device.ExpiresAt) {
					continue
				}
				if len(services) > 0 {
					if access, ok := services[0].(*messages.Service); ok && !visibleEvent(r.Context(), access, device, event) {
						continue
					}
				}
				if err := writeWebsocketEvent(connection, event); err != nil {
					return
				}
			case event := <-subscription.Replaced():
				_ = writeWebsocketEvent(connection, event)
				_ = connection.Close(websocket.StatusPolicyViolation, "device replaced")
				return
			case <-subscription.Shutdown():
				_ = connection.Close(websocket.StatusGoingAway, "reconnect and resync")
				return
			case <-pingTicker.C:
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				err := connection.Ping(ctx)
				cancel()
				if err != nil {
					return
				}
			case <-readDone:
				return
			}
		}
	}
}

func readWebsocket(connection *websocket.Conn, device deviceauth.Device, hub *realtime.Hub, broker *lantransfer.Broker, done chan<- struct{}, connectionID string) {
	defer close(done)
	for {
		messageType, contents, err := connection.Read(context.Background())
		if err != nil {
			return
		}
		if device.ExpiresAt != nil && !time.Now().Before(*device.ExpiresAt) {
			continue
		}
		if broker == nil || messageType != websocket.MessageText {
			continue
		}
		var signal lantransfer.ClientSignal
		decoder := json.NewDecoder(bytes.NewReader(contents))
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&signal); err != nil {
			publishLANError(hub, device.ID, connectionID, "LAN_SIGNAL_INVALID")
			continue
		}
		lanDevice := lantransfer.Device{ID: device.ID, Type: device.Type, ConnectionID: connectionID, Name: device.DisplayName, Trusted: device.Mode == devices.Trusted}
		deliveries, err := broker.Handle(lanDevice, signal, time.Now().UTC())
		if err != nil {
			publishLANError(hub, device.ID, connectionID, lanErrorCode(err))
			continue
		}
		publishLANDeliveries(hub, deliveries)
	}
}

func publishLANDeliveries(hub *realtime.Hub, deliveries []lantransfer.Delivery) {
	for _, delivery := range deliveries {
		hub.PublishToConnection(delivery.DeviceID, delivery.ConnectionID, delivery.Signal.Type, map[string]any{
			"session_id": delivery.Signal.SessionID,
			"data":       delivery.Signal.Data,
		})
	}
}

func publishLANError(hub *realtime.Hub, deviceID, connectionID, code string) {
	hub.PublishToConnection(deviceID, connectionID, "lan.error", map[string]any{"code": code})
}

func lanErrorCode(err error) string {
	switch {
	case errors.Is(err, lantransfer.ErrNonHostCandidate):
		return "LAN_NON_HOST_CANDIDATE"
	case errors.Is(err, lantransfer.ErrSignalForbidden):
		return "LAN_SIGNAL_FORBIDDEN"
	case errors.Is(err, lantransfer.ErrSessionBusy):
		return "LAN_SESSION_BUSY"
	case errors.Is(err, lantransfer.ErrSessionInvalid):
		return "LAN_SESSION_INVALID"
	default:
		return "LAN_SIGNAL_INVALID"
	}
}

func writeWebsocketEvent(connection *websocket.Conn, event realtime.Event) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return wsjson.Write(ctx, connection, event)
}

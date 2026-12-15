package httpserver

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"

	"transdot.local/transfer-assistant/server/internal/database"
	"transdot.local/transfer-assistant/server/internal/deviceauth"
	"transdot.local/transfer-assistant/server/internal/devices"
	"transdot.local/transfer-assistant/server/internal/messages"
	"transdot.local/transfer-assistant/server/internal/pairing"
	"transdot.local/transfer-assistant/server/internal/realtime"
	"transdot.local/transfer-assistant/server/internal/rebind"
)

type pairedBrowser struct {
	id, pollPath   string
	login, pairing *http.Cookie
	mode           string
	expiry         *time.Time
}

type pairingFixture struct {
	db      *sql.DB
	handler http.Handler
	request func(string, string, string, *http.Cookie) *http.Response
	pair    func(*http.Cookie, string, ...int) pairedBrowser
}

func newPairingFixture(t *testing.T) pairingFixture {
	t.Helper()
	db, err := database.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	insertAuthenticatedDevice(t, db, "master", deviceauth.AndroidMaster, "master-token")
	hub := realtime.NewHub()
	t.Cleanup(hub.Close)
	const maxBrowsers = 1
	handler := NewCompleteWithDeviceManagement(
		db, fakeSetupService{initialized: true}, deviceauth.NewService(db),
		pairing.NewService(db, 2*time.Minute, maxBrowsers, hub.Publish), nil, rebind.NewService(db, "instance-1", "ABCD-1234", time.Minute),
		devices.NewService(db, hub.RevokeDevices, hub.Publish), maxBrowsers,
		messages.NewService(db), nil, capabilityInstanceService{}, "https://example.test",
		nil, hub, http.NotFoundHandler(), slog.New(slog.NewTextHandler(io.Discard, nil)),
	)
	request := func(method, path, body string, cookie *http.Cookie) *http.Response {
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		if cookie != nil {
			r.AddCookie(cookie)
		} else if path != "/api/v1/pairing/sessions" {
			r.Header.Set("Authorization", "Bearer master-token")
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w.Result()
	}
	requireCookie := func(response *http.Response, name string) *http.Cookie {
		t.Helper()
		for _, cookie := range response.Cookies() {
			if cookie.Name == name && cookie.Value != "" {
				return cookie
			}
		}
		t.Fatalf("missing cookie %s", name)
		return nil
	}
	pair := func(previousLogin *http.Cookie, mode string, hours ...int) pairedBrowser {
		t.Helper()
		response := request("POST", "/api/v1/pairing/sessions", `{"device_name":"Office PC"}`, previousLogin)
		var session struct {
			QR string `json:"qr_payload"`
		}
		decodeResponse(t, response, http.StatusCreated, &session)
		pairCookie := requireCookie(response, pairingCookieName)
		var qr pairingActionRequest
		if err := json.Unmarshal([]byte(session.QR), &qr); err != nil {
			t.Fatal(err)
		}
		approve := map[string]any{"session_id": qr.SessionID, "qr_secret": qr.QRSecret}
		if len(hours) > 0 {
			approve["temporary_hours"] = hours[0]
		}
		if mode != "" {
			approve["authorization_mode"] = mode
		}
		body, err := json.Marshal(approve)
		if err != nil {
			t.Fatal(err)
		}
		decodeResponse(t, request("POST", "/api/v1/pairing/approve", string(body), nil), http.StatusOK, nil)
		pollPath := "/api/v1/pairing/sessions/" + qr.SessionID + "/status"
		response = request("GET", pollPath, "", pairCookie)
		decodeResponse(t, response, http.StatusOK, nil)
		login := requireCookie(response, browserCookieName)
		var auth struct {
			ID     string     `json:"device_id"`
			Name   string     `json:"display_name"`
			Mode   string     `json:"authorization_mode"`
			Expiry *time.Time `json:"authorization_expires_at"`
		}
		decodeResponse(t, request("GET", "/api/v1/auth/session", "", login), http.StatusOK, &auth)
		if auth.ID == "" || auth.Name != "Office PC" {
			t.Fatalf("unexpected identity: %+v", auth)
		}
		return pairedBrowser{auth.ID, pollPath, login, pairCookie, auth.Mode, auth.Expiry}
	}
	return pairingFixture{db, handler, request, pair}
}

func TestRevokedBrowserCanPairAgainWithSameName(t *testing.T) {
	fixture := newPairingFixture(t)
	request, pair := fixture.request, fixture.pair
	old := pair(nil, "")
	decodeResponse(t, request("POST", "/api/v1/messages/text", `{"text":"before"}`, nil), http.StatusCreated, nil)
	decodeResponse(t, request("DELETE", "/api/v1/devices/browsers/"+old.id, "", nil), http.StatusNoContent, nil)
	decodeResponse(t, request("GET", "/api/v1/auth/session", "", old.login), http.StatusUnauthorized, nil)
	// A WebSocket revocation can leave the previous login cookie in the browser.
	fresh := pair(old.login, "")
	if fresh.id == old.id || fresh.login.Value == old.login.Value {
		t.Fatal("pairing reused revoked browser credentials")
	}
	replay := request("GET", old.pollPath, "", old.pairing)
	var result struct{ Status string }
	decodeResponse(t, replay, http.StatusOK, &result)
	if result.Status != pairing.StatusRejected || len(replay.Cookies()) != 0 {
		t.Fatalf("revoked pairing replay: status %q, %d cookies", result.Status, len(replay.Cookies()))
	}
	decodeResponse(t, request("GET", "/api/v1/messages", "", old.login), http.StatusUnauthorized, nil)
	var sent messages.Message
	decodeResponse(t, request("POST", "/api/v1/messages/text", `{"text":"after"}`, nil), http.StatusCreated, &sent)
	var page messages.Page
	decodeResponse(t, request("GET", "/api/v1/messages", "", fresh.login), http.StatusOK, &page)
	if len(page.Messages) != 1 || page.Messages[0].ID != sent.ID {
		t.Fatalf("timeline after pairing again = %+v, want only the new message", page.Messages)
	}
}

func TestManualPairingRejectsInvalidModeAndUpgradeOnRetry(t *testing.T) {
	f := newPairingFixture(t)
	var session struct {
		Code string `json:"pairing_code"`
	}
	decodeResponse(t, f.request("POST", "/api/v1/pairing/sessions", "{}", nil), http.StatusCreated, &session)
	approve := func(mode string) *http.Response {
		return f.request("POST", "/api/v1/pairing/approve",
			`{"pairing_code":"`+session.Code+`","authorization_mode":`+mode+`}`, nil)
	}
	for _, value := range []string{"null", `""`, `"other"`} {
		decodeResponse(t, approve(value), http.StatusBadRequest, nil)
	}
	decodeResponse(t, approve(`"temporary"`), http.StatusOK, nil)
	decodeResponse(t, approve(`"temporary"`), http.StatusOK, nil)
	decodeResponse(t, approve(`"trusted"`), http.StatusBadRequest, nil)
}

func TestTemporaryHoursAreBoundToThePairingApproval(t *testing.T) {
	f := newPairingFixture(t)
	var session struct {
		Code string `json:"pairing_code"`
	}
	decodeResponse(t, f.request("POST", "/api/v1/pairing/sessions", "{}", nil), 201, &session)
	approve := func(options string) *http.Response {
		return f.request("POST", "/api/v1/pairing/approve", `{"pairing_code":"`+session.Code+`",`+options+`}`, nil)
	}
	const temporary = `"authorization_mode":"temporary"`
	for _, hours := range []string{`"2"`, "2.0", "1.5", "0", "4", "-1", "true", "null"} {
		decodeResponse(t, approve(temporary+`,"temporary_hours":`+hours), 400, nil)
	}
	decodeResponse(t, approve(`"authorization_mode":"trusted","temporary_hours":2`), 400, nil)
	decodeResponse(t, approve(`"temporary_hours":1`), 400, nil)
	decodeResponse(t, approve(temporary+`,"temporary_hours":2`), 200, nil)
	decodeResponse(t, approve(temporary+`,"temporary_hours":2`), 200, nil)
	decodeResponse(t, approve(temporary+`,"temporary_hours":3`), 400, nil)
	decodeResponse(t, approve(temporary), 400, nil)
}

func TestTemporaryHoursControlExpiryAndKeepHistoryPrivate(t *testing.T) {
	for _, hours := range []int{1, 2, 3} {
		t.Run(strconv.Itoa(hours), func(t *testing.T) {
			f := newPairingFixture(t)
			decodeResponse(t, f.request("POST", "/api/v1/messages/text", `{"text":"archive"}`, nil), 201, nil)
			start := time.Now()
			b := f.pair(nil, "temporary", hours)
			duration := time.Duration(hours) * time.Hour
			if b.mode != "temporary" || b.expiry == nil || b.expiry.Before(start.Add(duration-time.Millisecond)) || b.expiry.After(time.Now().Add(duration)) {
				t.Fatalf("mode %q, expiry %v, expected %d hours", b.mode, b.expiry, hours)
			}
			if b.login.MaxAge < hours*3600-5 || b.login.MaxAge > hours*3600 || b.login.Expires.Unix() != b.expiry.Unix() {
				t.Fatalf("unexpected cookie max age or expiry: %d, %v", b.login.MaxAge, b.login.Expires)
			}
			var replay devices.Authorization
			decodeResponse(t, f.request("GET", b.pollPath, "", b.pairing), 200, &replay)
			if replay.ExpiresAt == nil || !replay.ExpiresAt.Equal(*b.expiry) {
				t.Fatal("replaying the approved session changed its deadline")
			}
			var page messages.Page
			decodeResponse(t, f.request("GET", "/api/v1/messages", "", b.login), 200, &page)
			if len(page.Messages) != 0 {
				t.Fatal("temporary login exposed earlier history")
			}
			decodeResponse(t, f.request("DELETE", "/api/v1/devices/browsers/"+b.id, "", nil), 204, nil)
			decodeResponse(t, f.request("GET", "/api/v1/auth/session", "", b.login), 401, nil)
		})
	}
}

func TestTrustedPairingIncludesHistory(t *testing.T) {
	f := newPairingFixture(t)
	decodeResponse(t, f.request("POST", "/api/v1/messages/text", `{"text":"archive"}`, nil), 201, nil)
	b := f.pair(nil, "trusted")
	if b.mode != "trusted" || b.expiry != nil || b.login.MaxAge != 365*86400 {
		t.Fatalf("unexpected trusted session: mode=%s expires=%v maxAge=%d", b.mode, b.expiry, b.login.MaxAge)
	}
	var page messages.Page
	decodeResponse(t, f.request("GET", "/api/v1/messages", "", b.login), 200, &page)
	if len(page.Messages) != 1 {
		t.Fatal("trusted browser missing archive")
	}
}

func TestTemporaryPairingProtectsHistoryAndReportsOrigin(t *testing.T) {
	f := newPairingFixture(t)
	decodeResponse(t, f.request("POST", "/api/v1/messages/text", `{"text":"archive"}`, nil), 201, nil)
	start := time.Now()
	b := f.pair(nil, "temporary")
	if b.mode != "temporary" || b.expiry == nil || b.expiry.Before(start.Add(time.Hour-time.Second)) || b.expiry.After(time.Now().Add(time.Hour)) || b.login.MaxAge > 3600 || b.login.MaxAge < 3500 {
		t.Fatalf("unexpected temporary session: mode=%s expires=%v maxAge=%d", b.mode, b.expiry, b.login.MaxAge)
	}
	for _, path := range []string{"/api/v1/devices/browsers", "/api/v1/history/browsers"} {
		var listed struct {
			Devices []struct {
				Mode   string     `json:"authorization_mode"`
				Expiry *time.Time `json:"authorization_expires_at"`
			} `json:"devices"`
		}
		decodeResponse(t, f.request("GET", path, "", nil), 200, &listed)
		if len(listed.Devices) != 1 || listed.Devices[0].Mode != "temporary" || listed.Devices[0].Expiry == nil || !listed.Devices[0].Expiry.Equal(*b.expiry) {
			t.Fatalf("%s: %+v", path, listed)
		}
	}
	decodeResponse(t, f.request("POST", "/api/v1/history/request", "", b.login), 403, nil)
	decodeResponse(t, f.request("PATCH", "/api/v1/history/browsers/"+b.id, `{"decision":"approve"}`, nil), 403, nil)
	decodeResponse(t, f.request("POST", "/api/v1/rebind/sessions", "", b.login), 403, nil)
	type item struct {
		ID   string `json:"id"`
		Mode string `json:"source_authorization_mode"`
	}
	var sent item
	decodeResponse(t, f.request("POST", "/api/v1/messages/text", `{"text":"recent"}`, b.login), 201, &sent)
	if sent.Mode != "temporary" {
		t.Fatalf("sent origin: %+v", sent)
	}
	for _, path := range []string{"/api/v1/messages", "/api/v1/messages/" + sent.ID + "/context", "/api/v1/search?q=recent"} {
		var page struct{ Messages, Results []item }
		decodeResponse(t, f.request("GET", path, "", b.login), 200, &page)
		items := append(page.Messages, page.Results...)
		if len(items) != 1 || items[0] != sent {
			t.Fatalf("%s: %+v", path, items)
		}
	}
}

func TestTemporaryExpiryDisconnectsAndReleasesBrowserSlot(t *testing.T) {
	f := newPairingFixture(t)
	b := f.pair(nil, "temporary")
	// Move the persisted deadline close enough to exercise the live WebSocket timer.
	expiry := time.Now().Add(2 * time.Second)
	if _, err := f.db.Exec("UPDATE devices SET authorization_expires_at=? WHERE id=?", expiry.UnixMilli(), b.id); err != nil {
		t.Fatal(err)
	}
	replay := f.request("GET", b.pollPath, "", b.pairing)
	decodeResponse(t, replay, 200, nil)
	for _, cookie := range replay.Cookies() {
		if cookie.Name == browserCookieName && cookie.MaxAge > 2 {
			t.Fatal("poll extended the temporary authorization")
		}
	}
	server := httptest.NewServer(f.handler)
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+"/ws", &websocket.DialOptions{
		HTTPHeader: http.Header{"Cookie": []string{browserCookieName + "=" + b.login.Value}},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()
	assertRealtimeType(t, ctx, conn, "device.expired")
	if _, _, err = conn.Read(ctx); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatalf("expiry close: %v", err)
	}
	decodeResponse(t, f.request("GET", "/api/v1/auth/session", "", b.login), 401, nil)
	var result struct{ Status string }
	decodeResponse(t, f.request("GET", b.pollPath, "", b.pairing), 200, &result)
	if result.Status != pairing.StatusRejected {
		t.Fatalf("expired session: %+v", result)
	}
	for _, path := range []string{"/api/v1/devices/browsers", "/api/v1/history/browsers"} {
		var page struct{ Devices []any }
		decodeResponse(t, f.request("GET", path, "", nil), 200, &page)
		if len(page.Devices) != 0 {
			t.Fatalf("expired device listed: %s", path)
		}
	}
	f.pair(nil, "trusted")
}

func TestRealMessageFlowAcrossRESTWebsocketSearchDeleteAndRestart(t *testing.T) {
	dataDir := t.TempDir()
	db, err := database.Open(dataDir)
	if err != nil {
		t.Fatalf("database.Open() error = %v", err)
	}
	masterToken := "master-integration-token"
	browserToken := "browser-integration-token"
	insertAuthenticatedDevice(t, db, "master-integration", deviceauth.AndroidMaster, masterToken)
	insertAuthenticatedDevice(t, db, "browser-integration", deviceauth.WindowsBrowser, browserToken)

	hub := realtime.NewHub()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	handler := New(
		db, fakeSetupService{}, deviceauth.NewService(db), fakePairingService{},
		messages.NewService(db), hub, http.NotFoundHandler(), logger,
	)
	server := httptest.NewServer(handler)
	websocketURL, err := url.Parse(server.URL)
	if err != nil {
		t.Fatalf("parse websocket URL: %v", err)
	}
	websocketURL.Scheme = "ws"
	websocketURL.Path = "/ws"
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	browserSocket, _, err := websocket.Dial(ctx, websocketURL.String(), &websocket.DialOptions{
		HTTPHeader: http.Header{"Cookie": []string{browserCookieName + "=" + browserToken}},
	})
	if err != nil {
		t.Fatalf("dial browser websocket: %v", err)
	}
	defer browserSocket.CloseNow()
	androidSocket, _, err := websocket.Dial(ctx, websocketURL.String(), &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": []string{"Bearer " + masterToken}},
	})
	if err != nil {
		t.Fatalf("dial Android websocket: %v", err)
	}
	defer androidSocket.CloseNow()
	waitForConnections(t, ctx, hub, "browser-integration", "master-integration")

	fromBrowser := postText(t, server.URL, browserToken, false, "hello from Windows")
	assertRealtimeType(t, ctx, browserSocket, "message.created")
	assertRealtimeType(t, ctx, androidSocket, "message.created")
	fromAndroid := postText(t, server.URL, masterToken, true, "reply from Android")
	assertRealtimeType(t, ctx, browserSocket, "message.created")
	assertRealtimeType(t, ctx, androidSocket, "message.created")

	request, _ := http.NewRequest(http.MethodGet, server.URL+"/api/v1/messages?limit=50", nil)
	request.AddCookie(&http.Cookie{Name: browserCookieName, Value: browserToken})
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("list messages: %v", err)
	}
	var page messages.Page
	decodeResponse(t, response, http.StatusOK, &page)
	if len(page.Messages) != 2 || page.Messages[0].ID != fromBrowser.ID || page.Messages[1].ID != fromAndroid.ID {
		t.Fatalf("timeline = %+v, want browser then Android", page.Messages)
	}

	request, _ = http.NewRequest(http.MethodGet, server.URL+"/api/v1/search?q=reply", nil)
	request.Header.Set("Authorization", "Bearer "+masterToken)
	response, err = http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("search messages: %v", err)
	}
	var search struct {
		Results []messages.Message `json:"results"`
	}
	decodeResponse(t, response, http.StatusOK, &search)
	if len(search.Results) != 1 || search.Results[0].ID != fromAndroid.ID {
		t.Fatalf("search results = %+v", search.Results)
	}

	request, _ = http.NewRequest(http.MethodGet, server.URL+"/api/v1/messages/"+fromAndroid.ID+"/context", nil)
	request.AddCookie(&http.Cookie{Name: browserCookieName, Value: browserToken})
	response, err = http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("message context: %v", err)
	}
	var messageContext messages.Context
	decodeResponse(t, response, http.StatusOK, &messageContext)
	if messageContext.TargetMessageID != fromAndroid.ID || len(messageContext.Messages) != 2 {
		t.Fatalf("message context = %+v", messageContext)
	}

	request, _ = http.NewRequest(http.MethodDelete, server.URL+"/api/v1/messages/"+fromBrowser.ID, nil)
	request.Header.Set("Authorization", "Bearer "+masterToken)
	response, err = http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("delete message: %v", err)
	}
	decodeResponse(t, response, http.StatusNoContent, nil)
	assertRealtimeType(t, ctx, browserSocket, "message.deleted")
	assertRealtimeType(t, ctx, androidSocket, "message.deleted")

	hub.Close()
	server.Close()
	if err := db.Close(); err != nil {
		t.Fatalf("close first database: %v", err)
	}
	db, err = database.Open(dataDir)
	if err != nil {
		t.Fatalf("reopen database: %v", err)
	}
	defer db.Close()
	persisted, err := messages.NewService(db).List(context.Background(), "", 50)
	if err != nil || len(persisted.Messages) != 1 || persisted.Messages[0].ID != fromAndroid.ID {
		t.Fatalf("persisted messages = %+v, %v", persisted.Messages, err)
	}
}

func insertAuthenticatedDevice(t *testing.T, db interface {
	Exec(string, ...any) (sql.Result, error)
}, id, deviceType, token string) {
	t.Helper()
	tokenHash := sha256.Sum256([]byte(token))
	if _, err := db.Exec(`INSERT INTO devices (id, device_type, token_hash) VALUES (?, ?, ?)`, id, deviceType, tokenHash[:]); err != nil {
		t.Fatalf("insert %s device: %v", deviceType, err)
	}
}

func postText(t *testing.T, baseURL, token string, android bool, text string) messages.Message {
	t.Helper()
	body, _ := json.Marshal(map[string]string{"text": text})
	request, _ := http.NewRequest(http.MethodPost, baseURL+"/api/v1/messages/text", bytes.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	if android {
		request.Header.Set("Authorization", "Bearer "+token)
	} else {
		request.AddCookie(&http.Cookie{Name: browserCookieName, Value: token})
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("post text: %v", err)
	}
	var created messages.Message
	decodeResponse(t, response, http.StatusCreated, &created)
	return created
}

func decodeResponse(t *testing.T, response *http.Response, expectedStatus int, destination any) {
	t.Helper()
	defer response.Body.Close()
	if response.StatusCode != expectedStatus {
		body, _ := io.ReadAll(response.Body)
		t.Fatalf("HTTP status = %d, want %d; body = %s", response.StatusCode, expectedStatus, body)
	}
	if destination != nil {
		if err := json.NewDecoder(response.Body).Decode(destination); err != nil {
			t.Fatalf("decode HTTP response: %v", err)
		}
	}
}

func assertRealtimeType(t *testing.T, ctx context.Context, connection *websocket.Conn, expected string) {
	t.Helper()
	var event realtime.Event
	if err := wsjson.Read(ctx, connection, &event); err != nil {
		t.Fatalf("read realtime event: %v", err)
	}
	if event.Type != expected || event.EventID == "" || event.Timestamp.IsZero() {
		t.Fatalf("realtime event = %+v, want %s envelope", event, expected)
	}
}

func waitForConnections(t *testing.T, ctx context.Context, hub *realtime.Hub, deviceIDs ...string) {
	t.Helper()
	for {
		ready := true
		for _, deviceID := range deviceIDs {
			ready = ready && hub.ConnectionCount(deviceID) == 1
		}
		if ready {
			return
		}
		select {
		case <-ctx.Done():
			t.Fatal("websocket clients were not registered")
		default:
			time.Sleep(time.Millisecond)
		}
	}
}

package httpserver

import (
	"encoding/json"
	"net/http"
	"testing"
	"transdot.local/transfer-assistant/server/internal/messages"
)

func TestShareOnlyChosenHistoryWithTemporaryBrowser(t *testing.T) {
	f := newPairingFixture(t)
	create := func(value string) messages.Message {
		var m messages.Message
		decodeResponse(t, f.request("POST", "/api/v1/messages/text", `{"text":"`+value+`"}`, nil), 201, &m)
		return m
	}
	a := create("sampleFirst")
	secret := create("sampleHidden")
	b := create("sampleSecond")
	guest := f.pair(nil, "temporary")
	recent := create("sampleNew")
	share := func(cookie *http.Cookie, device string, expected int, ids ...string) int {
		data, _ := json.Marshal(map[string]any{"device_id": device, "message_ids": ids})
		var out struct{ Added int }
		decodeResponse(t, f.request("POST", "/api/v1/history/share", string(data), cookie), expected, &out)
		return out.Added
	}
	list := func() []messages.Message {
		var page messages.Page
		decodeResponse(t, f.request("GET", "/api/v1/messages", "", guest.login), 200, &page)
		return page.Messages
	}
	share(guest.login, guest.id, 401, a.ID)
	share(nil, "master", 409, a.ID)
	share(nil, guest.id, 409, a.ID, "missing")
	if len(list()) != 1 {
		t.Fatal("partial grant")
	}
	if share(nil, guest.id, 200, a.ID, b.ID, a.ID, recent.ID) != 2 || share(nil, guest.id, 200, a.ID) != 0 {
		t.Fatal("duplicate grant")
	}
	rows := list()
	if len(rows) != 3 || rows[0].ID != a.ID || rows[1].ID != b.ID || rows[2].ID != recent.ID || !rows[0].CreatedAt.Equal(a.CreatedAt) {
		t.Fatalf("timeline mismatch: %+v", rows)
	}
	for _, url := range []string{"/api/v1/search?q=sample", "/api/v1/messages/" + a.ID + "/context"} {
		var page struct{ Messages, Results []messages.Message }
		decodeResponse(t, f.request("GET", url, "", guest.login), 200, &page)
		for _, record := range append(page.Messages, page.Results...) {
			if record.ID == secret.ID {
				t.Fatal("leaked adjacent history")
			}
		}
	}
	decodeResponse(t, f.request("GET", "/api/v1/messages/"+secret.ID+"/context", "", guest.login), 404, nil)
	decodeResponse(t, f.request("DELETE", "/api/v1/messages/"+a.ID, "", guest.login), 403, nil)
	decodeResponse(t, f.request("PATCH", "/api/v1/messages/"+a.ID, `{"text":"edit","revision":0}`, guest.login), 403, nil)
	var original messages.Page
	decodeResponse(t, f.request("GET", "/api/v1/messages", "", nil), 200, &original)
	if len(original.Messages) != 4 {
		t.Fatal("reposted message")
	}
	decodeResponse(t, f.request("DELETE", "/api/v1/devices/browsers/"+guest.id, "", nil), 204, nil)
	share(nil, guest.id, 409, secret.ID)
	next := f.pair(nil, "temporary")
	guest = next
	if len(list()) != 0 {
		t.Fatal("grant leaked across pairings")
	}
}

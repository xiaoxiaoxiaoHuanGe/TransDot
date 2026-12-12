package lantransfer

import (
	"encoding/json"
	"errors"
	"testing"
)

var phone = Device{ID: "phone", Type: AndroidMaster, ConnectionID: "p"}
var win = Device{ID: "win", Type: WindowsBrowser, ConnectionID: "w", Name: "My PC", Trusted: true}
var tab = Device{ID: "tab", Type: WindowsBrowser, ConnectionID: "t", Name: "Browser", Trusted: true}
var guest = Device{ID: "guest", Type: WindowsBrowser, ConnectionID: "g", Name: "Public PC"}

func send(t *testing.T, b *Broker, d Device, kind, data string) []Delivery {
	t.Helper()
	got, err := b.Handle(d, ClientSignal{Type: kind, Data: json.RawMessage(data)}, testStart)
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func TestDiscoveryRequiresExplicitChoiceForMultipleComputers(t *testing.T) {
	b := NewBroker("i")
	send(t, b, win, "lan.ready", `{"kind":"desktop","standby":true}`)
	send(t, b, tab, "lan.ready", `{"kind":"web","standby":true}`)
	got := send(t, b, phone, "lan.ready", `{"discovery":true}`)
	if len(got) != 1 || got[0].Signal.Type != "lan.peers" || got[0].ConnectionID != "p" {
		t.Fatalf("unexpected discovery: %+v", got)
	}
	info, _ := json.Marshal(got[0].Signal.Data)
	var list struct {
		Peers []struct{ ID, Name, Kind string }
	}
	if json.Unmarshal(info, &list) != nil || len(list.Peers) != 2 {
		t.Fatalf("bad choices: %s", info)
	}
	if _, err := b.Handle(tab, ClientSignal{Type: "lan.select", Data: json.RawMessage(`{"device_id":"win"}`)}, testStart); !errors.Is(err, ErrSignalForbidden) {
		t.Fatal("browser could select", err)
	}
	got = send(t, b, phone, "lan.select", `{"device_id":"win"}`)
	if len(got) != 2 || got[1].ConnectionID != "w" || got[0].Signal.Type != SignalPeerOnline {
		t.Fatalf("bad selection %+v", got)
	}
	other := win
	other.ConnectionID = "another"
	if got := send(t, b, other, "lan.ready", `{"kind":"web","standby":true}`); len(got) > 0 {
		t.Fatal("background tab interrupted session")
	}
	if _, err := b.Handle(other, ClientSignal{Type: SignalOffer, SessionID: got[0].Signal.SessionID, Data: json.RawMessage(`{"sdp":"fake"}`)}, testStart); !errors.Is(err, ErrSessionInvalid) {
		t.Fatalf("wrong socket may send: %v", err)
	}
	if v := b.LeaveConnection(tab.ID, tab.ConnectionID); len(v) != 0 {
		t.Fatalf("unselected disconnect: %+v", v)
	}
	if v := b.LeaveConnection(win.ID, win.ConnectionID); len(v) != 2 || v[0].Signal.Type != SignalPeerOffline || v[1].Signal.Type != "lan.peers" {
		t.Fatalf("silently switched peer: %+v", v)
	}
}

func TestDiscoveryTemporaryMustBeExplicit(t *testing.T) {
	b := NewBroker("i")
	if _, err := b.Handle(guest, ClientSignal{Type: SignalReady, Data: json.RawMessage(`{"standby":true}`)}, testStart); !errors.Is(err, ErrSignalForbidden) {
		t.Fatal("guest standby", err)
	}
	send(t, b, phone, "lan.ready", `{"discovery":true}`)
	got := send(t, b, guest, "lan.ready", `{"kind":"web"}`)
	if len(got) != 1 || got[0].Signal.Type != "lan.peers" {
		t.Fatalf("auto-paired guest: %+v", got)
	}
	if v := send(t, b, phone, "lan.select", `{"device_id":"guest"}`); len(v) != 2 || v[1].DeviceID != "guest" {
		t.Fatalf("cannot choose guest: %+v", v)
	}
}

func TestDiscoveryAutomaticAndManual(t *testing.T) {
	b := NewBroker("i")
	send(t, b, win, "lan.ready", `{"standby":true,"kind":"desktop"}`)
	if got := b.Ready(phone, testStart); len(got) != 0 {
		t.Fatal("old phone selected standby computer", got)
	}
	b.Leave(phone.ID)
	got := send(t, b, phone, "lan.ready", `{"discovery":true}`)
	if len(got) != 3 || got[1].Signal.Type != "lan.peer_online" || got[2].ConnectionID != "w" {
		t.Fatalf("auto-connect: %+v", got)
	}
	b.Leave(phone.ID)
	got = send(t, b, phone, "lan.ready", `{"discovery":true,"manual":true}`)
	if len(got) != 1 || got[0].Signal.Type != "lan.peers" {
		t.Fatalf("manual: %+v", got)
	}
}

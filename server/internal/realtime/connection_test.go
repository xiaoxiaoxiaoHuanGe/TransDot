package realtime

import "testing"

func TestTargetOnlySelectedSocket(t *testing.T) {
	h := NewHub()
	active := h.SubscribeConnection("pc", "1")
	tab := h.SubscribeConnection("pc", "2")
	other := h.SubscribeConnection("other", "1")
	if !h.PublishToConnection("pc", "1", "lan.offer", "test") {
		t.Fatal("missing connection")
	}
	if h.PublishToConnection("pc", "stale", "lan.error", "test") {
		t.Fatal("stale connection matched")
	}
	h.PublishTo("pc", "message.created", "normal")
	if len(active.events) != 2 || len(tab.events) != 1 || len(other.events) != 0 {
		t.Fatal("wrong event recipients")
	}
	if (<-tab.events).Type != "message.created" {
		t.Fatal("offer leaked to another tab")
	}
}

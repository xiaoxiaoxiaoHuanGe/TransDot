package realtime

import (
	"sync"
	"testing"
	"time"
)

func TestSlowSubscriberIsToldToReconnectWithoutBlockingPeers(t *testing.T) {
	for _, direct := range []bool{false, true} {
		hub := NewHub()
		slow := hub.SubscribeConnection("desk", "slow")
		fast := hub.SubscribeConnection("desk", "fast")
		for i := 0; i < eventBufferSize+3; i++ {
			if direct {
				hub.PublishToConnection("desk", "slow", "message.shared", i)
				hub.PublishToConnection("desk", "fast", "message.shared", i)
			} else {
				hub.Publish("message.created", i)
			}
			select {
			case event := <-fast.Events():
				if event.Data != i {
					t.Fatal("out of order")
				}
			default:
				t.Fatal("a fast connection missed a message")
			}
		}
		select {
		case <-slow.Shutdown():
		default:
			t.Fatalf("overflow without resync (direct=%t)", direct)
		}
		select {
		case <-fast.Shutdown():
			t.Fatal("fast subscriber was disconnected")
		default:
		}
		hub.Close()
	}
}

func TestConcurrentPublishRevokeAndUnsubscribe(t *testing.T) {
	hub := NewHub()
	var group sync.WaitGroup
	for worker := 0; worker < 8; worker++ {
		group.Add(1)
		go func() {
			defer group.Done()
			for i := 0; i < 200; i++ {
				c := hub.Subscribe("device")
				hub.Publish("message.created", i)
				if i%7 == 0 {
					hub.RevokeDevices([]string{"device"})
				}
				hub.Unsubscribe(c)
			}
		}()
	}
	group.Wait()
	hub.Close()
	if hub.ConnectionCount("device") != 0 {
		t.Fatal("subscription leak")
	}
}

func TestHubPublishesRevokesAndShutsDown(t *testing.T) {
	hub := NewHub()
	first := hub.Subscribe("browser-1")
	second := hub.Subscribe("android-1")
	if hub.ConnectionCount("browser-1") != 1 {
		t.Fatal("browser subscription was not registered")
	}

	hub.Publish("message.created", map[string]string{"id": "message-1"})
	for name, subscription := range map[string]*Subscription{"first": first, "second": second} {
		select {
		case event := <-subscription.Events():
			if event.Type != "message.created" || event.EventID == "" || event.Timestamp.IsZero() {
				t.Fatalf("%s event = %+v", name, event)
			}
		case <-time.After(time.Second):
			t.Fatalf("%s did not receive published event", name)
		}
	}

	hub.RevokeDevices([]string{"browser-1"})
	select {
	case event := <-first.Replaced():
		if event.Type != "device.revoked" {
			t.Fatalf("replacement event = %+v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("revoked browser did not receive replacement event")
	}
	if hub.ConnectionCount("browser-1") != 0 {
		t.Fatal("revoked browser remained registered")
	}

	hub.Close()
	select {
	case <-second.Shutdown():
	case <-time.After(time.Second):
		t.Fatal("active connection did not receive shutdown")
	}
}

func TestPublishToOnlyReachesTargetDevice(t *testing.T) {
	hub := NewHub()
	target := hub.Subscribe("target")
	other := hub.Subscribe("other")

	if !hub.PublishTo("target", "lan.peer_online", map[string]string{"session_id": "session-1"}) {
		t.Fatal("target was not connected")
	}
	select {
	case event := <-target.Events():
		if event.Type != "lan.peer_online" {
			t.Fatalf("target event = %#v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("target received nothing")
	}
	select {
	case event := <-other.Events():
		t.Fatalf("other received %#v", event)
	default:
	}
	if hub.PublishTo("missing", "lan.peer_online", nil) {
		t.Fatal("missing target reported connected")
	}
}

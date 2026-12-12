package lantransfer

import (
	"encoding/json"
	"errors"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

const (
	AndroidMaster  = "android_master"
	WindowsBrowser = "windows_browser"

	SignalSelect      = "lan.select"
	SignalPeers       = "lan.peers"
	SignalReady       = "lan.ready"
	SignalPeerOnline  = "lan.peer_online"
	SignalPeerOffline = "lan.peer_offline"
	SignalOffer       = "lan.offer"
	SignalAnswer      = "lan.answer"
	SignalICE         = "lan.ice"
	SignalConnected   = "lan.connected"
	SignalCancel      = "lan.cancel"
	SignalCancelled   = "lan.cancelled"
	SignalLeave       = "lan.leave"
)

var (
	ErrSessionBusy      = errors.New("LAN session is busy")
	ErrSessionInvalid   = errors.New("LAN session is invalid")
	ErrSignalForbidden  = errors.New("LAN signal is forbidden for this device")
	ErrNonHostCandidate = errors.New("only Host ICE candidates are allowed")
	ErrSignalInvalid    = errors.New("LAN signal is invalid")
)

type Device struct {
	ID, Type, ConnectionID, Name string
	Trusted                      bool
}

type ClientSignal struct {
	Type      string          `json:"type"`
	SessionID string          `json:"session_id,omitempty"`
	Timestamp time.Time       `json:"timestamp"`
	Data      json.RawMessage `json:"data,omitempty"`
}

type ServerSignal struct {
	Type      string    `json:"type"`
	SessionID string    `json:"session_id,omitempty"`
	Timestamp time.Time `json:"timestamp"`
	Data      any       `json:"data,omitempty"`
}

type Delivery struct {
	DeviceID     string
	ConnectionID string
	Signal       ServerSignal
}

type endpoint struct {
	Device
	kind                       string
	discovery, manual, standby bool
	order                      uint64
}

type peerInfo struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Temporary bool   `json:"temporary"`
	Kind      string `json:"kind"`
}

func (p endpoint) info() peerInfo {
	return peerInfo{ID: p.ID, Name: p.Name, Temporary: p.Type == WindowsBrowser && !p.Trusted, Kind: p.kind}
}

func (p endpoint) deliver(signal ServerSignal) Delivery {
	return Delivery{DeviceID: p.ID, ConnectionID: p.ConnectionID, Signal: signal}
}

type session struct {
	id                     string
	phone, computer        endpoint
	createdAt, connectedAt time.Time
}

type Broker struct {
	mu        sync.Mutex
	phone     *endpoint
	computers map[socket]endpoint
	active    *session
	order     uint64
}

type socket struct{ deviceID, connectionID string }

func (d Device) socket() socket { return socket{d.ID, d.ConnectionID} }

func NewBroker(instanceID string) *Broker {
	return &Broker{computers: make(map[socket]endpoint)}
}

// Ready preserves the original explicit, foreground-only handshake.
func (b *Broker) Ready(device Device, now time.Time) []Delivery {
	result, _ := b.Handle(device, ClientSignal{Type: SignalReady}, now)
	return result
}

func (b *Broker) ready(device Device, data json.RawMessage, now time.Time) ([]Delivery, error) {
	var opts struct {
		Kind      string `json:"kind"`
		Standby   bool   `json:"standby"`
		Discovery bool   `json:"discovery"`
		Manual    bool   `json:"manual"`
	}
	if !validDevice(device) || len(data) > 0 && json.Unmarshal(data, &opts) != nil {
		return nil, ErrSignalInvalid
	}
	var out []Delivery
	b.order++
	p := endpoint{Device: device, order: b.order}
	if device.Type == AndroidMaster {
		p.discovery, p.manual, p.kind = opts.Discovery, opts.Manual, "android"
		if b.phone != nil && b.phone.socket() != device.socket() {
			out = b.remove(b.phone.socket(), now)
		}
		b.phone = &p
	} else {
		if opts.Standby && !device.Trusted {
			return nil, ErrSignalForbidden
		}
		p.standby = opts.Standby
		p.kind = "web"
		if opts.Kind == "desktop" {
			p.kind = "desktop"
		}
		// Only replace an old-style foreground connection for an old-style phone.
		// Background tabs must never evict a transfer.
		if b.phone != nil && !b.phone.discovery && !p.standby && b.active != nil && b.active.computer.socket() != device.socket() {
			out = b.remove(b.active.computer.socket(), now)
		}
		b.computers[device.socket()] = p
	}
	return append(out, b.discover(now)...), nil
}

// Collapse tabs sharing an authorization. Prefer an explicitly opened panel,
// then the most recently ready socket. Pin that socket for the entire session.
func (b *Broker) candidates() map[string]endpoint {
	choices := make(map[string]endpoint)
	for _, p := range b.computers {
		if p.standby && !b.phone.discovery {
			continue
		}
		old, exists := choices[p.ID]
		if !exists || old.standby && !p.standby || old.standby == p.standby && old.order < p.order {
			choices[p.ID] = p
		}
	}
	return choices
}

func (b *Broker) discover(now time.Time) []Delivery {
	if b.phone == nil || b.active != nil {
		return nil
	}
	choices := b.candidates()
	if !b.phone.discovery {
		var last endpoint
		for _, p := range choices {
			if p.order > last.order {
				last = p
			}
		}
		if last.ID != "" {
			return b.connect(last, now)
		}
		return nil
	}
	peers := make([]peerInfo, 0, len(choices))
	var single endpoint
	for _, p := range choices {
		peers = append(peers, p.info())
		single = p
	}
	sort.Slice(peers, func(i, j int) bool {
		if peers[i].Name != peers[j].Name {
			return peers[i].Name < peers[j].Name
		}
		return peers[i].ID < peers[j].ID
	})
	result := []Delivery{b.phone.deliver(ServerSignal{Type: SignalPeers, Timestamp: now, Data: map[string]any{"peers": peers}})}
	if len(peers) > 1 || len(peers) == 1 && !single.Trusted {
		b.phone.manual = true
	}
	if len(peers) == 1 && !b.phone.manual {
		result = append(result, b.connect(single, now)...)
	}
	return result
}

func (b *Broker) connect(pc endpoint, now time.Time) []Delivery {
	b.active = &session{id: uuid.NewString(), phone: *b.phone, computer: pc, createdAt: now}
	toPhone := ServerSignal{Type: SignalPeerOnline, SessionID: b.active.id, Timestamp: now}
	toComputer := toPhone
	if b.phone.discovery {
		toPhone.Data = pc.info()
		toComputer.Data = b.phone.info()
	}
	return []Delivery{b.phone.deliver(toPhone), pc.deliver(toComputer)}
}

func (b *Broker) Handle(device Device, signal ClientSignal, now time.Time) ([]Delivery, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.expire(now)
	switch signal.Type {
	case SignalReady:
		return b.ready(device, signal.Data, now)
	case SignalSelect:
		if device.Type != AndroidMaster || b.phone == nil || !b.phone.discovery || b.phone.socket() != device.socket() {
			return nil, ErrSignalForbidden
		}
		if b.active != nil {
			return nil, ErrSessionBusy
		}
		var choice struct {
			ID string `json:"device_id"`
		}
		if json.Unmarshal(signal.Data, &choice) != nil || choice.ID == "" {
			return nil, ErrSignalInvalid
		}
		pc, ok := b.candidates()[choice.ID]
		if !ok {
			return nil, ErrSessionInvalid
		}
		return b.connect(pc, now), nil
	}
	if b.active == nil || signal.SessionID != b.active.id {
		return nil, ErrSessionInvalid
	}
	var target endpoint
	switch {
	case device.Type == AndroidMaster && device.socket() == b.active.phone.socket():
		target = b.active.computer
	case device.Type == WindowsBrowser && device.socket() == b.active.computer.socket():
		target = b.active.phone
	default:
		return nil, ErrSessionInvalid
	}
	switch signal.Type {
	case SignalOffer:
		if device.Type != WindowsBrowser || !validSDP(signal.Data) {
			return nil, ErrSignalForbidden
		}
	case SignalAnswer:
		if device.Type != AndroidMaster || !validSDP(signal.Data) {
			return nil, ErrSignalForbidden
		}
	case SignalICE:
		candidate, ok := candidateValue(signal.Data)
		if !ok {
			return nil, ErrSignalInvalid
		}
		if !isHostCandidate(candidate) {
			return nil, ErrNonHostCandidate
		}
	case SignalConnected:
		if b.active.connectedAt.IsZero() {
			b.active.connectedAt = now
		}
		return nil, nil
	case SignalCancel:
		b.active = nil
		b.phone.manual = true
		return []Delivery{target.deliver(ServerSignal{Type: SignalCancelled, SessionID: signal.SessionID, Timestamp: now})}, nil
	case SignalLeave:
		return b.leave(device.socket(), now), nil
	default:
		return nil, ErrSignalInvalid
	}
	return []Delivery{target.deliver(ServerSignal{Type: signal.Type, SessionID: signal.SessionID, Timestamp: now, Data: signal.Data})}, nil
}

func (b *Broker) LeaveConnection(deviceID, connectionID string) []Delivery {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.leave(socket{deviceID, connectionID}, time.Now().UTC())
}

func (b *Broker) Leave(deviceID string) []Delivery {
	b.mu.Lock()
	defer b.mu.Unlock()
	now := time.Now().UTC()
	if b.phone != nil && b.phone.ID == deviceID {
		return b.remove(b.phone.socket(), now)
	}
	var out []Delivery
	removed := false
	for key := range b.computers {
		if key.deviceID == deviceID {
			out = append(out, b.remove(key, now)...)
			removed = true
		}
	}
	if removed && b.phone != nil && b.phone.discovery {
		out = append(out, b.discover(now)...)
	}
	return out
}

func (b *Broker) leave(key socket, now time.Time) []Delivery {
	_, wasComputer := b.computers[key]
	out := b.remove(key, now)
	if wasComputer && b.phone != nil && b.phone.discovery {
		out = append(out, b.discover(now)...)
	}
	return out
}

func (b *Broker) remove(key socket, now time.Time) []Delivery {
	if b.phone != nil && b.phone.socket() == key {
		b.phone = nil
	}
	delete(b.computers, key)
	if b.active == nil {
		return nil
	}
	var target endpoint
	switch key {
	case b.active.phone.socket():
		target = b.active.computer
	case b.active.computer.socket():
		target = b.active.phone
		b.phone.manual = true
	default:
		return nil
	}
	signal := ServerSignal{Type: SignalPeerOffline, SessionID: b.active.id, Timestamp: now}
	b.active = nil
	return []Delivery{target.deliver(signal)}
}

func (b *Broker) expire(now time.Time) {
	if b.active == nil {
		return
	}
	if b.active.connectedAt.IsZero() && now.Sub(b.active.createdAt) >= 2*time.Minute || !b.active.connectedAt.IsZero() && now.Sub(b.active.connectedAt) >= 12*time.Hour {
		b.active = nil
		b.phone.manual = true
	}
}
func validDevice(device Device) bool {
	return device.ID != "" && (device.Type == AndroidMaster || device.Type == WindowsBrowser)
}

func validSDP(raw json.RawMessage) bool {
	var data struct {
		SDP string `json:"sdp"`
	}
	return json.Unmarshal(raw, &data) == nil && strings.TrimSpace(data.SDP) != ""
}
func candidateValue(raw json.RawMessage) (string, bool) {
	var data struct {
		Candidate     string  `json:"candidate"`
		SDPMid        *string `json:"sdp_mid"`
		SDPMLineIndex *int    `json:"sdp_mline_index"`
	}
	if json.Unmarshal(raw, &data) != nil || strings.TrimSpace(data.Candidate) == "" {
		return "", false
	}
	if data.SDPMLineIndex == nil {
		return "", false
	}
	if data.SDPMid != nil && strings.TrimSpace(*data.SDPMid) == "" {
		return "", false
	}
	if data.SDPMLineIndex != nil && *data.SDPMLineIndex < 0 {
		return "", false
	}
	return data.Candidate, true
}
func isHostCandidate(candidate string) bool {
	fields := strings.Fields(strings.ToLower(candidate))
	for index := 0; index+1 < len(fields); index++ {
		if fields[index] == "typ" {
			return fields[index+1] == "host"
		}
	}
	return false
}

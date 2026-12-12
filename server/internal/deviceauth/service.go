package deviceauth

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"transdot.local/transfer-assistant/server/internal/devices"
)

const (
	AndroidMaster  = "android_master"
	WindowsBrowser = "windows_browser"
)

var (
	ErrUnauthorized  = errors.New("device token is invalid")
	ErrDeviceRevoked = errors.New("device token has been revoked")
	ErrDeviceExpired = errors.New("device authorization has expired")
)

type Device struct {
	devices.Authorization
	ID          string
	Type        string
	DisplayName string
}

type Service struct {
	db *sql.DB
}

func NewService(db *sql.DB) *Service {
	return &Service{db: db}
}

func (s *Service) Authenticate(ctx context.Context, token, expectedType string) (Device, error) {
	token = strings.TrimSpace(token)
	if token == "" {
		return Device{}, ErrUnauthorized
	}

	tokenHash := sha256.Sum256([]byte(token))
	var device Device
	var revokedAt sql.NullString
	var expiry sql.NullInt64
	err := s.db.QueryRowContext(ctx, `
		SELECT id, device_type, display_name, revoked_at, authorization_mode, authorization_expires_at
		FROM devices
		WHERE token_hash = ?
	`, tokenHash[:]).Scan(&device.ID, &device.Type, &device.DisplayName, &revokedAt, &device.Mode, &expiry)
	if errors.Is(err, sql.ErrNoRows) {
		return Device{}, ErrUnauthorized
	}
	if err != nil {
		return Device{}, fmt.Errorf("query device token: %w", err)
	}
	if revokedAt.Valid {
		return Device{}, ErrDeviceRevoked
	}
	if device.Type != expectedType {
		return Device{}, ErrUnauthorized
	}
	device.ExpiresAt = devices.ExpiryTime(expiry)
	if device.ExpiresAt != nil && !time.Now().Before(*device.ExpiresAt) {
		return Device{}, ErrDeviceExpired
	}

	if _, err := s.db.ExecContext(ctx, `
		UPDATE devices
		SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
		WHERE id = ? AND revoked_at IS NULL
	`, device.ID); err != nil {
		return Device{}, fmt.Errorf("update device last seen: %w", err)
	}

	return device, nil
}

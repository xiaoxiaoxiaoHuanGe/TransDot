package pairing

import (
	"context"
	cryptorand "crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"math/big"
	"strings"
	"time"

	"github.com/google/uuid"

	"transdot.local/transfer-assistant/server/internal/devices"
)

const (
	StatusPending  = "pending"
	StatusApproved = "approved"
	StatusRejected = "rejected"
	StatusExpired  = "expired"
	StatusConsumed = "consumed"

	randomTokenBytes   = 32
	maxFailedAttempts  = 5
	maxCodeValue       = 1_000_000
	maxCodeInsertTries = 10
	timestampFormat    = "2006-01-02T15:04:05.000000000Z07:00"
)

var (
	ErrNotInitialized      = errors.New("server has no Android master")
	ErrInvalidPairing      = errors.New("pairing credential is invalid")
	ErrInvalidMode         = errors.New("invalid pairing authorization mode")
	ErrInvalidHours        = errors.New("invalid temporary authorization duration")
	ErrPairingExpired      = errors.New("pairing session is expired")
	ErrReplacementRequired = errors.New("an active Windows browser must be replaced")
	ErrBrowserLimitReached = errors.New("maximum active browser device count reached")
)

type Session struct {
	ID           string
	Code         string
	QRSecret     string
	BrowserToken string
	ExpiresAt    time.Time
	DeviceName   string
}

type Credential struct {
	AuthorizationMode string
	TemporaryHours    *int
	SessionID         string
	QRSecret          string
	Code              string
}

type PollResult struct {
	Status       string `json:"status"`
	BrowserToken string `json:"-"`
	devices.Authorization
}

type Service struct {
	db          *sql.DB
	ttl         time.Duration
	random      io.Reader
	now         func() time.Time
	maxBrowsers int
	publish     func(string, any)
}

func NewService(db *sql.DB, ttl time.Duration, maxBrowsers int, publish func(string, any)) *Service {
	return &Service{db: db, ttl: ttl, random: cryptorand.Reader, now: time.Now, maxBrowsers: maxBrowsers, publish: publish}
}

func (s *Service) Create(ctx context.Context, deviceName string) (Session, error) {
	deviceName, err := devices.NormalizeDisplayName(deviceName)
	if err != nil {
		return Session{}, err
	}
	now := s.now().UTC()
	if err := s.expireOldSessions(ctx, now); err != nil {
		return Session{}, err
	}

	var masterCount int
	if err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM devices
		WHERE device_type = 'android_master' AND revoked_at IS NULL
	`).Scan(&masterCount); err != nil {
		return Session{}, fmt.Errorf("count Android masters: %w", err)
	}
	if masterCount != 1 {
		return Session{}, ErrNotInitialized
	}

	for attempt := 0; attempt < maxCodeInsertTries; attempt++ {
		code, err := s.randomCode()
		if err != nil {
			return Session{}, err
		}
		qrSecret, err := s.randomToken()
		if err != nil {
			return Session{}, err
		}
		browserToken, err := s.randomToken()
		if err != nil {
			return Session{}, err
		}

		codeHash := sha256.Sum256([]byte(code))
		qrSecretHash := sha256.Sum256([]byte(qrSecret))
		browserTokenHash := sha256.Sum256([]byte(browserToken))
		session := Session{
			ID:           uuid.NewString(),
			Code:         code,
			QRSecret:     qrSecret,
			BrowserToken: browserToken,
			ExpiresAt:    now.Add(s.ttl),
			DeviceName:   deviceName,
		}

		_, err = s.db.ExecContext(ctx, `
			INSERT INTO pairing_sessions (
				id, code_hash, qr_secret_hash, browser_token_hash,
				created_at, expires_at, requested_device_name
			) VALUES (?, ?, ?, ?, ?, ?, ?)
		`, session.ID, codeHash[:], qrSecretHash[:], browserTokenHash[:],
			formatTime(now), formatTime(session.ExpiresAt), deviceName)
		if err == nil {
			return session, nil
		}
		if !strings.Contains(err.Error(), "UNIQUE constraint failed: pairing_sessions.code_hash") {
			return Session{}, fmt.Errorf("create pairing session: %w", err)
		}
	}

	return Session{}, errors.New("could not generate a unique pairing code")
}

func (s *Service) Approve(ctx context.Context, credential Credential, masterDeviceID string, _ bool) error {
	mode := credential.AuthorizationMode
	if mode != "" && mode != devices.Trusted && mode != devices.Temporary {
		return ErrInvalidMode
	}
	hours := credential.TemporaryHours
	if hours != nil && (mode != devices.Temporary || *hours < 1 || *hours > 3) {
		return ErrInvalidHours
	}
	if mode == devices.Temporary && hours == nil {
		defaultHours := 1
		hours = &defaultHours
	}
	now := s.now().UTC()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin pairing approval: %w", err)
	}
	defer tx.Rollback()

	session, err := s.findAndValidateSession(ctx, tx, credential, now)
	if err != nil {
		return err
	}

	var activeBrowsers int
	if err := tx.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM active_devices
		WHERE device_type = 'windows_browser'
	`).Scan(&activeBrowsers); err != nil {
		return fmt.Errorf("count active Windows browsers: %w", err)
	}
	if activeBrowsers >= s.maxBrowsers {
		return ErrBrowserLimitReached
	}

	// Retrying may confirm the decision but must not change it or its time.
	result, err := tx.ExecContext(ctx, `
		UPDATE pairing_sessions
		SET status = 'approved',
		    approved_by_device_id = ?, approved_at = COALESCE(approved_at, ?),
		    authorization_mode = NULLIF(?, ''), temporary_hours = ?
		WHERE id = ? AND (status = 'pending' OR
		    (status='approved' AND COALESCE(authorization_mode, '')=? AND temporary_hours IS ?))
	`, masterDeviceID, formatTime(now), mode, hours, session.id, mode, hours)
	if err != nil {
		return fmt.Errorf("approve pairing session: %w", err)
	}
	if n, err := result.RowsAffected(); err != nil || n != 1 {
		return ErrInvalidPairing
	}

	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit pairing approval: %w", err)
	}
	return nil
}

func (s *Service) Reject(ctx context.Context, credential Credential) error {
	now := s.now().UTC()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin pairing rejection: %w", err)
	}
	defer tx.Rollback()

	session, err := s.findAndValidateSession(ctx, tx, credential, now)
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE pairing_sessions
		SET status = 'rejected', rejected_at = ?
		WHERE id = ? AND status IN ('pending', 'approved')
	`, formatTime(now), session.id); err != nil {
		return fmt.Errorf("reject pairing session: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit pairing rejection: %w", err)
	}
	return nil
}

func (s *Service) Poll(ctx context.Context, sessionID, browserToken string) (PollResult, error) {
	now := s.now().UTC()
	browserToken = strings.TrimSpace(browserToken)
	if strings.TrimSpace(sessionID) == "" || browserToken == "" {
		return PollResult{}, ErrInvalidPairing
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return PollResult{}, fmt.Errorf("begin pairing poll: %w", err)
	}
	defer tx.Rollback()

	var status, expiresAtRaw string
	var storedBrowserHash []byte
	var requestedDeviceName string
	var mode string
	var hours int
	var browserDeviceID sql.NullString
	err = tx.QueryRowContext(ctx, `
		SELECT status, expires_at, browser_token_hash,
		       requested_device_name, browser_device_id, COALESCE(authorization_mode, ''),
		       COALESCE(temporary_hours, 1)
		FROM pairing_sessions WHERE id = ?
	`, sessionID).Scan(
		&status, &expiresAtRaw, &storedBrowserHash,
		&requestedDeviceName, &browserDeviceID, &mode, &hours,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return PollResult{}, ErrInvalidPairing
	}
	if err != nil {
		return PollResult{}, fmt.Errorf("query pairing poll: %w", err)
	}

	providedHash := sha256.Sum256([]byte(browserToken))
	if subtle.ConstantTimeCompare(providedHash[:], storedBrowserHash) != 1 {
		return PollResult{}, ErrInvalidPairing
	}

	expiresAt, err := time.Parse(time.RFC3339Nano, expiresAtRaw)
	if err != nil {
		return PollResult{}, fmt.Errorf("parse pairing expiry: %w", err)
	}
	if (status == StatusPending || status == StatusApproved) && !now.Before(expiresAt) {
		if _, err := tx.ExecContext(ctx, `
			UPDATE pairing_sessions SET status = 'expired'
			WHERE id = ? AND status IN ('pending', 'approved')
		`, sessionID); err != nil {
			return PollResult{}, fmt.Errorf("expire pairing session: %w", err)
		}
		if err := tx.Commit(); err != nil {
			return PollResult{}, fmt.Errorf("commit pairing expiry: %w", err)
		}
		return PollResult{Status: StatusExpired}, nil
	}

	switch status {
	case StatusPending, StatusRejected, StatusExpired:
		return PollResult{Status: status}, nil
	case StatusConsumed:
		if !browserDeviceID.Valid {
			return PollResult{}, ErrInvalidPairing
		}
		var expiry sql.NullInt64
		err := tx.QueryRowContext(ctx, `
			SELECT authorization_mode, authorization_expires_at FROM active_devices
			WHERE id = ? AND token_hash = ?
		`, browserDeviceID.String, providedHash[:]).Scan(&mode, &expiry)
		if errors.Is(err, sql.ErrNoRows) {
			return PollResult{Status: StatusRejected}, nil
		}
		if err != nil {
			return PollResult{}, fmt.Errorf("verify consumed browser device: %w", err)
		}
		return PollResult{Status: StatusApproved, BrowserToken: browserToken, Authorization: devices.Authorization{Mode: mode, ExpiresAt: devices.ExpiryTime(expiry)}}, nil
	case StatusApproved:
		return s.consumeApprovedSession(ctx, tx, sessionID, providedHash[:], browserToken, requestedDeviceName, mode, hours, now)
	default:
		return PollResult{}, fmt.Errorf("unknown pairing status %q", status)
	}
}

type sessionRow struct {
	id             string
	status         string
	expiresAt      time.Time
	failedAttempts int
}

func (s *Service) findAndValidateSession(
	ctx context.Context,
	tx *sql.Tx,
	credential Credential,
	now time.Time,
) (sessionRow, error) {
	var row sessionRow
	var expiresAtRaw string
	var storedSecretHash []byte

	if strings.TrimSpace(credential.SessionID) != "" {
		err := tx.QueryRowContext(ctx, `
			SELECT id, status, expires_at, failed_attempts, qr_secret_hash
			FROM pairing_sessions WHERE id = ?
		`, strings.TrimSpace(credential.SessionID)).Scan(
			&row.id, &row.status, &expiresAtRaw, &row.failedAttempts, &storedSecretHash,
		)
		if errors.Is(err, sql.ErrNoRows) {
			return sessionRow{}, ErrInvalidPairing
		}
		if err != nil {
			return sessionRow{}, fmt.Errorf("query pairing session: %w", err)
		}
		providedHash := sha256.Sum256([]byte(strings.TrimSpace(credential.QRSecret)))
		if subtle.ConstantTimeCompare(providedHash[:], storedSecretHash) != 1 {
			if err := s.recordFailedAttempt(ctx, tx, row); err != nil {
				return sessionRow{}, err
			}
			return sessionRow{}, ErrInvalidPairing
		}
	} else {
		code := strings.ReplaceAll(strings.TrimSpace(credential.Code), " ", "")
		if len(code) != 6 || strings.Trim(code, "0123456789") != "" {
			return sessionRow{}, ErrInvalidPairing
		}
		codeHash := sha256.Sum256([]byte(code))
		err := tx.QueryRowContext(ctx, `
			SELECT id, status, expires_at, failed_attempts
			FROM pairing_sessions
			WHERE code_hash = ? AND status IN ('pending', 'approved')
			ORDER BY created_at DESC LIMIT 1
		`, codeHash[:]).Scan(&row.id, &row.status, &expiresAtRaw, &row.failedAttempts)
		if errors.Is(err, sql.ErrNoRows) {
			if err := s.recordFailedManualAttempt(ctx, tx, now); err != nil {
				return sessionRow{}, err
			}
			return sessionRow{}, ErrInvalidPairing
		}
		if err != nil {
			return sessionRow{}, fmt.Errorf("query pairing code: %w", err)
		}
	}

	parsedExpiry, err := time.Parse(time.RFC3339Nano, expiresAtRaw)
	if err != nil {
		return sessionRow{}, fmt.Errorf("parse pairing expiry: %w", err)
	}
	row.expiresAt = parsedExpiry
	if !now.Before(row.expiresAt) {
		if _, err := tx.ExecContext(ctx, `
			UPDATE pairing_sessions SET status = 'expired'
			WHERE id = ? AND status IN ('pending', 'approved')
		`, row.id); err != nil {
			return sessionRow{}, fmt.Errorf("expire pairing credential: %w", err)
		}
		if err := tx.Commit(); err != nil {
			return sessionRow{}, fmt.Errorf("commit pairing expiry: %w", err)
		}
		return sessionRow{}, ErrPairingExpired
	}
	if row.status != StatusPending && row.status != StatusApproved {
		return sessionRow{}, ErrInvalidPairing
	}
	return row, nil
}

func (s *Service) recordFailedManualAttempt(ctx context.Context, tx *sql.Tx, now time.Time) error {
	if _, err := tx.ExecContext(ctx, `
		UPDATE pairing_sessions
		SET failed_attempts = CASE
		        WHEN expires_at > ? THEN MIN(failed_attempts + 1, ?)
		        ELSE failed_attempts
		    END,
		    status = CASE
		        WHEN expires_at <= ? OR failed_attempts + 1 >= ? THEN 'expired'
		        ELSE status
		    END
		WHERE status IN ('pending', 'approved')
	`, formatTime(now), maxFailedAttempts, formatTime(now), maxFailedAttempts); err != nil {
		return fmt.Errorf("record failed manual pairing attempt: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit failed manual pairing attempt: %w", err)
	}
	return nil
}

func (s *Service) recordFailedAttempt(ctx context.Context, tx *sql.Tx, row sessionRow) error {
	nextAttempts := row.failedAttempts + 1
	status := row.status
	if nextAttempts >= maxFailedAttempts {
		nextAttempts = maxFailedAttempts
		status = StatusExpired
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE pairing_sessions SET failed_attempts = ?, status = ? WHERE id = ?
	`, nextAttempts, status, row.id); err != nil {
		return fmt.Errorf("record failed pairing attempt: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit failed pairing attempt: %w", err)
	}
	return nil
}

func (s *Service) consumeApprovedSession(
	ctx context.Context,
	tx *sql.Tx,
	sessionID string,
	browserTokenHash []byte,
	browserToken string,
	requestedDeviceName string,
	mode string,
	hours int,
	now time.Time,
) (PollResult, error) {
	var activeBrowsers int
	if err := tx.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM active_devices
		WHERE device_type = 'windows_browser'
	`).Scan(&activeBrowsers); err != nil {
		return PollResult{}, fmt.Errorf("count browsers during pairing consumption: %w", err)
	}
	if activeBrowsers >= s.maxBrowsers {
		if _, err := tx.ExecContext(ctx, `
			UPDATE pairing_sessions
			SET status = 'rejected', rejected_at = ?
			WHERE id = ? AND status = 'approved'
		`, formatTime(now), sessionID); err != nil {
			return PollResult{}, fmt.Errorf("reject browser beyond device limit: %w", err)
		}
		if err := tx.Commit(); err != nil {
			return PollResult{}, fmt.Errorf("commit browser limit rejection: %w", err)
		}
		return PollResult{}, ErrBrowserLimitReached
	}

	browserDeviceID := uuid.NewString()
	// Legacy approvals keep long-lived access without implicitly granting history.
	allowHistory := mode == devices.Trusted
	if mode == "" {
		mode = devices.Trusted
	}
	var expiry sql.NullInt64
	if mode == devices.Temporary {
		expiry = sql.NullInt64{Valid: true, Int64: now.Add(time.Duration(hours) * time.Hour).UnixMilli()}
	}
	auth := devices.Authorization{Mode: mode, ExpiresAt: devices.ExpiryTime(expiry)}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO devices (id, device_type, token_hash, display_name, authorization_mode, authorization_expires_at, history_allowed)
		VALUES (?, 'windows_browser', ?, ?, ?, ?, ?)
	`, browserDeviceID, browserTokenHash, requestedDeviceName, mode, expiry, allowHistory); err != nil {
		return PollResult{}, fmt.Errorf("create Windows browser device: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE pairing_sessions
		SET status = 'consumed', browser_device_id = ?, consumed_at = ?
		WHERE id = ? AND status = 'approved'
	`, browserDeviceID, formatTime(now), sessionID); err != nil {
		return PollResult{}, fmt.Errorf("consume pairing session: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return PollResult{}, fmt.Errorf("commit pairing consumption: %w", err)
	}
	if s.publish != nil {
		s.publish("device.created", map[string]any{"id": browserDeviceID, "display_name": requestedDeviceName, "authorization_mode": mode, "authorization_expires_at": auth.ExpiresAt})
	}

	return PollResult{Status: StatusApproved, BrowserToken: browserToken, Authorization: auth}, nil
}

func (s *Service) expireOldSessions(ctx context.Context, now time.Time) error {
	if _, err := s.db.ExecContext(ctx, `
		UPDATE pairing_sessions SET status = 'expired'
		WHERE status IN ('pending', 'approved') AND expires_at <= ?
	`, formatTime(now)); err != nil {
		return fmt.Errorf("expire old pairing sessions: %w", err)
	}
	if _, err := s.db.ExecContext(ctx, `
		DELETE FROM pairing_sessions
		WHERE status IN ('rejected', 'expired', 'consumed') AND expires_at <= ?
	`, formatTime(now.Add(-time.Hour))); err != nil {
		return fmt.Errorf("delete old pairing sessions: %w", err)
	}
	return nil
}

func (s *Service) randomToken() (string, error) {
	raw := make([]byte, randomTokenBytes)
	if _, err := io.ReadFull(s.random, raw); err != nil {
		return "", fmt.Errorf("generate pairing secret: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

func (s *Service) randomCode() (string, error) {
	value, err := cryptorand.Int(s.random, big.NewInt(maxCodeValue))
	if err != nil {
		return "", fmt.Errorf("generate pairing code: %w", err)
	}
	return fmt.Sprintf("%06d", value.Int64()), nil
}

func formatTime(value time.Time) string {
	return value.UTC().Format(timestampFormat)
}

package httpserver

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"transdot.local/transfer-assistant/server/internal/devices"
	"transdot.local/transfer-assistant/server/internal/pairing"
)

type pairingActionRequest struct {
	SessionID         string          `json:"session_id"`
	QRSecret          string          `json:"qr_secret"`
	PairingCode       string          `json:"pairing_code"`
	ReplaceExisting   bool            `json:"replace_existing"`
	AuthorizationMode json.RawMessage `json:"authorization_mode,omitempty"`
}

type pairingCreateRequest struct {
	DeviceName string `json:"device_name"`
}

func createPairingSession(service pairingService, limiter *attemptLimiter, logger *slog.Logger) http.HandlerFunc {
	return createPairingSessionWithInstance(service, limiter, nil, "", logger)
}

func createPairingSessionWithInstance(service pairingService, limiter *attemptLimiter, instances instanceService, configuredURL string, logger *slog.Logger) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		allowed, retryAfter := limiter.AllowWithRetryAfter(remoteIP(r.RemoteAddr), time.Now())
		if !allowed {
			seconds := max(1, int((retryAfter+time.Second-1)/time.Second))
			w.Header().Set("Retry-After", strconv.Itoa(seconds))
			writeError(w, http.StatusTooManyRequests, "RATE_LIMITED", "Too many pairing sessions. Try again later.")
			return
		}
		request := pairingCreateRequest{DeviceName: devices.DefaultBrowserName}
		if r.ContentLength != 0 {
			if err := decodeJSONBody(w, r, &request); err != nil {
				writeError(w, http.StatusBadRequest, "INVALID_REQUEST", "Request body must be valid JSON.")
				return
			}
		}
		if strings.TrimSpace(request.DeviceName) == "" {
			request.DeviceName = devices.DefaultBrowserName
		}
		normalizedName, nameErr := devices.NormalizeDisplayName(request.DeviceName)
		if nameErr != nil {
			writePairingError(w, nameErr, logger)
			return
		}
		session, err := service.Create(r.Context(), normalizedName)
		switch {
		case err == nil:
			payload := map[string]any{
				"v":           1,
				"session_id":  session.ID,
				"qr_secret":   session.QRSecret,
				"device_name": session.DeviceName,
			}
			if instances != nil {
				identity, identityErr := instances.Get(r.Context())
				if identityErr != nil {
					logger.Error("read instance for pairing QR", "error", identityErr)
					writeError(w, 500, "INTERNAL_ERROR", "Internal server error.")
					return
				}
				serverURL := configuredURL
				if serverURL == "" {
					scheme := "http"
					if r.TLS != nil {
						scheme = "https"
					}
					serverURL = scheme + "://" + r.Host
				}
				payload["v"], payload["kind"], payload["server_url"], payload["instance_id"], payload["expires_at"] = 2, "pairing", serverURL, identity.ID, session.ExpiresAt.UTC().Format(time.RFC3339Nano)
			}
			qrPayload, marshalErr := json.Marshal(payload)
			if marshalErr != nil {
				logger.Error("marshal pairing QR payload", "error", marshalErr)
				writeError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Internal server error.")
				return
			}
			setPairingCookie(w, session.BrowserToken, session.ExpiresAt)
			writeJSON(w, http.StatusCreated, map[string]any{
				"session_id":            session.ID,
				"pairing_code":          session.Code,
				"qr_payload":            string(qrPayload),
				"expires_at":            session.ExpiresAt.UTC().Format(time.RFC3339Nano),
				"poll_interval_seconds": 2,
				"device_name":           session.DeviceName,
			})
		case errors.Is(err, pairing.ErrNotInitialized):
			writeError(w, http.StatusConflict, "SETUP_REQUIRED", "Android Master setup is required first.")
		default:
			logger.Error("create pairing session", "error", err)
			writeError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Internal server error.")
		}
	}
}

func pairingStatus(service pairingService, logger *slog.Logger) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		cookie, err := r.Cookie(pairingCookieName)
		if err != nil {
			writeError(w, http.StatusUnauthorized, "PAIRING_INVALID", "Pairing session is invalid.")
			return
		}
		result, err := service.Poll(r.Context(), r.PathValue("id"), cookie.Value)
		if err != nil {
			writePairingError(w, err, logger)
			return
		}
		if result.BrowserToken != "" {
			setBrowserCookie(w, result.BrowserToken, result.ExpiresAt)
			clearPairingCookie(w)
		}
		writeJSON(w, http.StatusOK, result)
	}
}

func approvePairing(
	authService deviceAuthenticator,
	service pairingService,
	limiter *attemptLimiter,
	logger *slog.Logger,
) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !limiter.Allow(remoteIP(r.RemoteAddr), time.Now()) {
			writeError(w, http.StatusTooManyRequests, "RATE_LIMITED", "Too many pairing attempts. Try again later.")
			return
		}
		master, ok := authenticateMaster(w, r, authService, logger)
		if !ok {
			return
		}
		var request struct {
			pairingActionRequest
			TemporaryHours json.RawMessage `json:"temporary_hours"`
		}
		if err := decodeJSONBody(w, r, &request); err != nil {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST", "Request body must be valid JSON.")
			return
		}
		credential := pairingCredential(request.pairingActionRequest)
		// Only omission selects the legacy policy. Invalid explicit values must
		// never grant a long-lived login.
		if raw := request.AuthorizationMode; raw != nil {
			if err := json.Unmarshal(raw, &credential.AuthorizationMode); err != nil || credential.AuthorizationMode == "" {
				writePairingError(w, pairing.ErrInvalidMode, logger)
				return
			}
		}
		if raw := request.TemporaryHours; raw != nil {
			// Preserve the distinction between an omitted value and an explicit
			// null or zero. Only the former gets the one-hour default.
			var hours int
			if err := json.Unmarshal(raw, &hours); err != nil {
				writePairingError(w, pairing.ErrInvalidHours, logger)
				return
			}
			credential.TemporaryHours = &hours
		}
		err := service.Approve(r.Context(), credential, master.ID, request.ReplaceExisting)
		if err != nil {
			writePairingError(w, err, logger)
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"status": pairing.StatusApproved})
	}
}

func rejectPairing(
	authService deviceAuthenticator,
	service pairingService,
	limiter *attemptLimiter,
	logger *slog.Logger,
) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !limiter.Allow(remoteIP(r.RemoteAddr), time.Now()) {
			writeError(w, http.StatusTooManyRequests, "RATE_LIMITED", "Too many pairing attempts. Try again later.")
			return
		}
		if _, ok := authenticateMaster(w, r, authService, logger); !ok {
			return
		}
		var request pairingActionRequest
		if err := decodeJSONBody(w, r, &request); err != nil {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST", "Request body must be valid JSON.")
			return
		}
		if err := service.Reject(r.Context(), pairingCredential(request)); err != nil {
			writePairingError(w, err, logger)
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"status": pairing.StatusRejected})
	}
}

func pairingCredential(request pairingActionRequest) pairing.Credential {
	return pairing.Credential{
		SessionID: strings.TrimSpace(request.SessionID),
		QRSecret:  strings.TrimSpace(request.QRSecret),
		Code:      strings.ReplaceAll(strings.TrimSpace(request.PairingCode), " ", ""),
	}
}

func writePairingError(w http.ResponseWriter, err error, logger *slog.Logger) {
	switch {
	case errors.Is(err, pairing.ErrInvalidMode):
		writeError(w, http.StatusBadRequest, "INVALID_AUTHORIZATION_MODE", "Invalid pairing authorization mode.")
	case errors.Is(err, pairing.ErrInvalidHours):
		writeError(w, http.StatusBadRequest, "INVALID_TEMPORARY_HOURS", "Temporary access requires 1, 2 or 3 hours.")
	case errors.Is(err, pairing.ErrPairingExpired):
		writeError(w, http.StatusGone, "PAIRING_EXPIRED", "Pairing session has expired.")
	case errors.Is(err, pairing.ErrInvalidPairing):
		writeError(w, http.StatusBadRequest, "PAIRING_INVALID", "Pairing session or credential is invalid.")
	case errors.Is(err, pairing.ErrReplacementRequired):
		writeError(w, http.StatusConflict, "WINDOWS_REPLACEMENT_REQUIRED", "An active Windows browser already exists.")
	case errors.Is(err, pairing.ErrBrowserLimitReached):
		writeError(w, http.StatusConflict, "BROWSER_LIMIT_REACHED", "Maximum browser device count reached. Revoke a browser on Android first.")
	case errors.Is(err, devices.ErrInvalidDisplayName):
		writeError(w, http.StatusBadRequest, "INVALID_DEVICE_NAME", "Device name must contain 1 to 64 characters without control characters.")
	default:
		logger.Error("pairing request", "error", err)
		writeError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Internal server error.")
	}
}

func setPairingCookie(w http.ResponseWriter, token string, expiresAt time.Time) {
	maxAge := int(time.Until(expiresAt).Seconds())
	if maxAge < 1 {
		maxAge = 1
	}
	http.SetCookie(w, &http.Cookie{
		Name:     pairingCookieName,
		Value:    token,
		Path:     "/api/v1/pairing",
		MaxAge:   maxAge,
		Expires:  expiresAt.UTC(),
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})
}

func clearPairingCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     pairingCookieName,
		Value:    "",
		Path:     "/api/v1/pairing",
		MaxAge:   -1,
		Expires:  time.Unix(1, 0).UTC(),
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})
}

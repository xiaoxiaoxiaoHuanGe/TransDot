package httpserver

import (
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"transdot.local/transfer-assistant/server/internal/deviceauth"
	"transdot.local/transfer-assistant/server/internal/messages"
)

const (
	browserCookieName = "transfer_browser_v1"
	browserCookieAge  = 365 * 24 * time.Hour
	pairingCookieName = "transfer_pairing_v1"
)

func browserSession(authService deviceAuthenticator, logger *slog.Logger) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		cookie, err := r.Cookie(browserCookieName)
		if err != nil {
			writeError(w, http.StatusUnauthorized, "UNAUTHORIZED", "Browser is not paired.")
			return
		}
		device, err := authService.Authenticate(r.Context(), cookie.Value, deviceauth.WindowsBrowser)
		if !handleBrowserAuthenticationError(w, err, logger) {
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"authenticated":            true,
			"device_id":                device.ID,
			"device_type":              device.Type,
			"display_name":             device.DisplayName,
			"authorization_mode":       device.Mode,
			"authorization_expires_at": device.ExpiresAt,
		})
	}
}

func authenticateDevice(w http.ResponseWriter, r *http.Request, authService deviceAuthenticator, logger *slog.Logger) (deviceauth.Device, bool) {
	header := strings.TrimSpace(r.Header.Get("Authorization"))
	if header != "" {
		scheme, token, found := strings.Cut(header, " ")
		if !found || !strings.EqualFold(scheme, "Bearer") || strings.TrimSpace(token) == "" {
			writeError(w, http.StatusUnauthorized, "UNAUTHORIZED", "Authentication is required.")
			return deviceauth.Device{}, false
		}
		device, err := authService.Authenticate(r.Context(), strings.TrimSpace(token), deviceauth.AndroidMaster)
		if !handleAuthenticationError(w, err, logger) {
			return deviceauth.Device{}, false
		}
		*r = *r.WithContext(messages.WithViewer(r.Context(), device.ID))
		return device, true
	}

	cookie, err := r.Cookie(browserCookieName)
	if err != nil || strings.TrimSpace(cookie.Value) == "" {
		writeError(w, http.StatusUnauthorized, "UNAUTHORIZED", "Authentication is required.")
		return deviceauth.Device{}, false
	}
	device, err := authService.Authenticate(r.Context(), cookie.Value, deviceauth.WindowsBrowser)
	if !handleBrowserAuthenticationError(w, err, logger) {
		return deviceauth.Device{}, false
	}
	*r = *r.WithContext(messages.WithViewer(r.Context(), device.ID))
	return device, true
}

func handleBrowserAuthenticationError(w http.ResponseWriter, err error, logger *slog.Logger) bool {
	if errors.Is(err, deviceauth.ErrDeviceRevoked) || errors.Is(err, deviceauth.ErrDeviceExpired) {
		clearBrowserCookie(w)
	}
	return handleAuthenticationError(w, err, logger)
}

func authenticateMaster(w http.ResponseWriter, r *http.Request, authService deviceAuthenticator, logger *slog.Logger) (deviceauth.Device, bool) {
	header := strings.TrimSpace(r.Header.Get("Authorization"))
	scheme, token, found := strings.Cut(header, " ")
	if !found || !strings.EqualFold(scheme, "Bearer") || strings.TrimSpace(token) == "" {
		writeError(w, http.StatusUnauthorized, "UNAUTHORIZED", "Android Master authentication is required.")
		return deviceauth.Device{}, false
	}
	device, err := authService.Authenticate(r.Context(), strings.TrimSpace(token), deviceauth.AndroidMaster)
	if !handleAuthenticationError(w, err, logger) {
		return deviceauth.Device{}, false
	}
	*r = *r.WithContext(messages.WithViewer(r.Context(), device.ID))
	return device, true
}

func handleAuthenticationError(w http.ResponseWriter, err error, logger *slog.Logger) bool {
	switch {
	case err == nil:
		return true
	case errors.Is(err, deviceauth.ErrDeviceRevoked):
		writeError(w, http.StatusUnauthorized, "DEVICE_REVOKED", "This device has been revoked.")
	case errors.Is(err, deviceauth.ErrDeviceExpired):
		writeError(w, http.StatusUnauthorized, "DEVICE_EXPIRED", "This device authorization has expired.")
	case errors.Is(err, deviceauth.ErrUnauthorized):
		writeError(w, http.StatusUnauthorized, "UNAUTHORIZED", "Authentication is required.")
	default:
		logger.Error("authenticate device", "error", err)
		writeError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Internal server error.")
	}
	return false
}

func setBrowserCookie(w http.ResponseWriter, token string, expiry *time.Time) {
	expiresAt := time.Now().UTC().Add(browserCookieAge)
	maxAge := int(browserCookieAge.Seconds())
	if expiry != nil {
		expiresAt = *expiry
		maxAge = max(1, int(time.Until(expiresAt).Seconds()))
	}
	http.SetCookie(w, &http.Cookie{
		Name:     browserCookieName,
		Value:    token,
		Path:     "/",
		MaxAge:   maxAge,
		Expires:  expiresAt,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})
}

func clearBrowserCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name: browserCookieName, Value: "", Path: "/", MaxAge: -1,
		Expires: time.Unix(1, 0).UTC(), HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
	})
}

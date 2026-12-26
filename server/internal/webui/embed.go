package webui

import (
	"bytes"
	"crypto/sha256"
	"embed"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
	"time"
)

// dist contains the Vite production build. The Docker build replaces the
// checked-in placeholder with the real build before compiling the Go binary.
//
//go:embed dist
var embeddedAssets embed.FS

type handler struct {
	assets   fs.FS
	index    []byte
	indexTag string
}

func NewHandler() (http.Handler, error) {
	assets, err := fs.Sub(embeddedAssets, "dist")
	if err != nil {
		return nil, fmt.Errorf("open embedded web assets: %w", err)
	}
	index, err := fs.ReadFile(assets, "index.html")
	if err != nil {
		return nil, fmt.Errorf("read embedded index.html: %w", err)
	}

	return &handler{assets: assets, index: index, indexTag: fmt.Sprintf(`"%x"`, sha256.Sum256(index))}, nil
}

func (h *handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, http.StatusText(http.StatusMethodNotAllowed), http.StatusMethodNotAllowed)
		return
	}

	assetPath := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	if assetPath == "." || assetPath == "" {
		h.serveIndex(w, r)
		return
	}

	if strings.HasPrefix(assetPath, "assets/") {
		w.Header().Add("Vary", "Accept-Encoding")
		// Ranges refer to the original resource, never an encoded byte offset.
		if r.Header.Get("Range") == "" {
			for _, coding := range acceptedCodings(r.Header.Get("Accept-Encoding")) {
				suffix := ".br"
				if coding == "gzip" {
					suffix = ".gz"
				}
				if h.serveAsset(w, r, assetPath, suffix, coding) {
					return
				}
			}
		}
	}
	if h.serveAsset(w, r, assetPath, "", "") {
		return
	}

	// Client-side routes are served by the same SPA entry point. API and
	// WebSocket paths are intercepted by the HTTP router before reaching here.
	h.serveIndex(w, r)
}

// Prefer Brotli for equal weights. Do not send a coding the client explicitly disabled.
func acceptedCodings(value string) []string {
	br, gz, wildcard := -1.0, -1.0, 0.0
	for _, part := range strings.Split(strings.ToLower(value), ",") {
		name, params, hasParams := strings.Cut(part, ";")
		weight := 1.0
		if hasParams {
			key, raw, ok := strings.Cut(params, "=")
			parsed, err := strconv.ParseFloat(strings.TrimSpace(raw), 64)
			if !ok || strings.TrimSpace(key) != "q" || err != nil || !(parsed >= 0 && parsed <= 1) {
				weight = 0
			} else {
				weight = parsed
			}
		}
		switch strings.TrimSpace(name) {
		case "br":
			br = weight
		case "gzip":
			gz = weight
		case "*":
			wildcard = weight
		}
	}
	if br < 0 {
		br = wildcard
	}
	if gz < 0 {
		gz = wildcard
	}
	switch {
	case br > 0 && gz > br:
		return []string{"gzip", "br"}
	case br > 0 && gz > 0:
		return []string{"br", "gzip"}
	case br > 0:
		return []string{"br"}
	case gz > 0:
		return []string{"gzip"}
	default:
		return nil
	}
}

func (h *handler) serveAsset(w http.ResponseWriter, r *http.Request, name, suffix, coding string) bool {
	file, err := h.assets.Open(name + suffix)
	if err != nil {
		return false
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || info.IsDir() {
		return false
	}
	// Embedded regular files implement io.ReadSeeker. Avoid copying the entire
	// JS bundle to a fresh byte slice for every open tab.
	reader, ok := file.(io.ReadSeeker)
	if !ok {
		contents, err := io.ReadAll(file)
		if err != nil {
			http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
			return true
		}
		reader = bytes.NewReader(contents)
	}
	if mimeType := mime.TypeByExtension(path.Ext(name)); mimeType != "" {
		w.Header().Set("Content-Type", mimeType)
	}
	if strings.HasPrefix(name, "assets/") {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	}
	if coding != "" {
		w.Header().Set("Content-Encoding", coding)
		w.Header().Set("Content-Length", strconv.FormatInt(info.Size(), 10))
	}
	http.ServeContent(w, r, name, info.ModTime(), reader)
	return true
}

func (h *handler) serveIndex(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("ETag", h.indexTag)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	http.ServeContent(w, r, "index.html", time.Time{}, bytes.NewReader(h.index))
}

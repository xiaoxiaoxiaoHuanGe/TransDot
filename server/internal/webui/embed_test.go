package webui

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
)

func TestBuildAssetsNegotiateStaticRepresentations(t *testing.T) {
	h := &handler{
		assets: fstest.MapFS{
			"assets/app-123.js":    {Data: []byte("plain script")},
			"assets/app-123.js.br": {Data: []byte("brotli")},
			"assets/app-123.js.gz": {Data: []byte("gzip")},
			"assets/style.css":     {Data: []byte("plain style")},
		},
		index: []byte("<app/>"),
	}
	cases := []struct{ url, accept, encoding, body string }{
		{"app-123.js", "gzip, deflate, br", "br", "brotli"},
		{"app-123.js", "gzip;q=1, br;q=0.2", "gzip", "gzip"},
		{"app-123.js", "gzip;q=0, br;q=0", "", "plain script"},
		{"app-123.js", "gzip, br;q=0", "gzip", "gzip"},
		{"app-123.js", "GZip", "gzip", "gzip"},
		{"app-123.js", "", "", "plain script"},
		{"style.css", "gzip, br", "", "plain style"},
	}
	for _, tc := range cases {
		for _, method := range []string{http.MethodGet, http.MethodHead} {
			r := httptest.NewRequest(method, "/assets/"+tc.url, nil)
			r.Header.Set("Accept-Encoding", tc.accept)
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != 200 || w.Header().Get("Content-Encoding") != tc.encoding ||
				(method == http.MethodGet && w.Body.String() != tc.body) || (method == http.MethodHead && w.Body.Len() != 0) {
				t.Errorf("%s %s accepted %q, got %d,%q,%q", method, tc.url, tc.accept, w.Code, w.Header().Get("Content-Encoding"), w.Body.String())
			}
			if !strings.Contains(w.Header().Get("Vary"), "Accept-Encoding") || !strings.Contains(w.Header().Get("Cache-Control"), "immutable") {
				t.Errorf("missing variant/cache headers: %v", w.Header())
			}
			if strings.HasSuffix(tc.url, ".js") && !strings.Contains(w.Header().Get("Content-Type"), "javascript") {
				t.Error("lost content type")
			}
		}
	}
	r := httptest.NewRequest("GET", "/assets/app-123.js", nil)
	r.Header.Set("Accept-Encoding", "br")
	r.Header.Set("Range", "bytes=1-3")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusPartialContent || w.Body.String() != "lai" {
		t.Fatalf("range: %d %q", w.Code, w.Body.String())
	}
}

func TestIndexRevalidatesAndDeepLinksStillLoad(t *testing.T) {
	h, err := NewHandler()
	if err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", "/room", nil))
	body, _ := io.ReadAll(w.Result().Body)
	if w.Code != 200 || len(body) == 0 || w.Header().Get("Cache-Control") != "no-cache" {
		t.Fatal("SPA fallback lost")
	}
	etag := w.Header().Get("ETag")
	if etag == "" {
		t.Fatal("index validator missing")
	}
	r := httptest.NewRequest("GET", "/", nil)
	r.Header.Set("If-None-Match", etag)
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 304 || w.Body.Len() != 0 {
		t.Fatal("unchanged entry was retransmitted")
	}
}

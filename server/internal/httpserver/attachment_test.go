package httpserver

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"transdot.local/transfer-assistant/server/internal/database"
	"transdot.local/transfer-assistant/server/internal/deviceauth"
	transferfiles "transdot.local/transfer-assistant/server/internal/files"
	"transdot.local/transfer-assistant/server/internal/messages"
	"transdot.local/transfer-assistant/server/internal/realtime"
)

func TestHTMLFileAttachment(t *testing.T) {
	dir := t.TempDir()
	db, err := database.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	const token = "test-only-master"
	insertAuthenticatedDevice(t, db, "test-device", deviceauth.AndroidMaster, token)
	hub := realtime.NewHub()
	svc := transferfiles.NewService(db, transferfiles.Config{
		DataDir: dir, MaxFileBytes: 2048, MaxBatchBytes: 4096, MaxBatchItems: 20,
		FilePoolMaxBytes: 8192, FileTTL: time.Hour, FileMessageTTL: 24 * time.Hour, UploadSessionTTL: time.Hour,
	}, hub.Publish)
	h := NewWithFiles(db, fakeSetupService{}, deviceauth.NewService(db), fakePairingService{}, messages.NewService(db), svc, hub, http.NotFoundHandler(), slog.New(slog.NewTextHandler(io.Discard, nil)))
	do := func(method, path, ct, size string, data []byte, authorized bool) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, bytes.NewReader(data))
		req.Header.Set("Content-Type", ct)
		req.Header.Set("Content-Length", fmt.Sprint(len(data)))
		if size != "" {
			req.Header.Set("X-File-Size", size)
		}
		if authorized {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	const name = "静态示例.html"
	src := []byte("<!doctype html><title>示例</title><p>独立文件</p>")
	info, _ := json.Marshal(map[string]any{"items": []transferfiles.UploadItem{{Filename: name, SizeBytes: int64(len(src)), MIMEType: "text/html", Kind: "file"}}})
	response := do("POST", "/api/v1/upload-batches", "application/json", "", info, true)
	var batch struct {
		Uploads []struct {
			URL    string `json:"upload_url"`
			Format string `json:"upload_format"`
		} `json:"uploads"`
	}
	if response.Code != 201 || json.Unmarshal(response.Body.Bytes(), &batch) != nil || len(batch.Uploads) != 1 {
		t.Fatalf("batch: %d %s", response.Code, response.Body.String())
	}
	ticket := batch.Uploads[0]
	if ticket.Format != "multipart" {
		t.Errorf("HTML ticket missing form upload support: %q", ticket.Format)
	}
	form := func(n int, data []byte) ([]byte, string) {
		var b bytes.Buffer
		wr := multipart.NewWriter(&b)
		for i := 0; i < n; i++ {
			p, e := wr.CreateFormFile("file", name)
			if e != nil {
				t.Fatal(e)
			}
			p.Write(data)
		}
		wr.Close()
		return b.Bytes(), wr.FormDataContentType()
	}
	size := fmt.Sprint(len(src))
	good, ct := form(1, src)
	if got := do("PUT", ticket.URL, ct, size, good, false); got.Code != 401 {
		t.Fatalf("unauthenticated upload %d", got.Code)
	}
	for _, tc := range []struct {
		count int
		data  []byte
		size  string
	}{{1, src, "0"}, {1, src[:3], size}, {2, src, size}, {1, append(src, 0), size}} {
		b, typ := form(tc.count, tc.data)
		if got := do("PUT", ticket.URL, typ, tc.size, b, true); got.Code != 400 {
			t.Fatalf("invalid upload: %d", got.Code)
		}
	}
	if got := do("PUT", ticket.URL, ct, size, good[:len(good)-12], true); got.Code != 400 {
		t.Fatalf("truncated upload: %d", got.Code)
	}
	sent := do("PUT", ticket.URL, ct, size, good, true)
	var msg messages.Message
	if sent.Code != 201 || json.Unmarshal(sent.Body.Bytes(), &msg) != nil || msg.File == nil {
		t.Fatalf("file rejected: %d %s", sent.Code, sent.Body)
	}
	if got := do("GET", msg.File.DownloadURL, "", "", nil, false); got.Code != 401 {
		t.Fatalf("unauthenticated download %d", got.Code)
	}
	down := do("GET", msg.File.DownloadURL, "", "", nil, true)
	disp, params, err := mime.ParseMediaType(down.Header().Get("Content-Disposition"))
	if err != nil || down.Code != 200 || !bytes.Equal(down.Body.Bytes(), src) || disp != "attachment" || params["filename"] != name || down.Header().Get("X-Content-Type-Options") != "nosniff" || down.Header().Get("Content-Type") != "application/octet-stream" {
		t.Fatalf("download %d, headers %v", down.Code, down.Header())
	}
}

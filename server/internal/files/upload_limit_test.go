package files

import (
	"context"
	"errors"
	"io"
	"testing"
)

type zeroUpload struct{}

func (zeroUpload) Read(b []byte) (int, error) { clear(b); return len(b), nil }

func TestProductionUploadBoundary(t *testing.T) {
	const limit = 300 << 20
	cfg := testConfig(t, limit)
	cfg.MaxBatchBytes = 500 << 20
	svc, _, _ := testService(t, cfg)
	ctx := context.Background()
	item := UploadItem{Filename: "boundary.mp4", MIMEType: "video/mp4", SizeBytes: limit + 1, Kind: KindFile}
	if _, err := svc.CreateBatch(ctx, "windows-1", []UploadItem{item}); !errors.Is(err, ErrFileTooLarge) {
		t.Fatalf("over limit: %v", err)
	}
	item.SizeBytes = limit
	if _, err := svc.CreateBatch(ctx, "windows-1", []UploadItem{item, item}); !errors.Is(err, ErrBatchTooLarge) {
		t.Fatalf("over batch: %v", err)
	}
	if testing.Short() {
		return
	}
	batch, err := svc.CreateBatch(ctx, "windows-1", []UploadItem{item})
	if err != nil {
		t.Fatal(err)
	}
	ticket := batch.Uploads[0]
	if _, err := svc.CompleteUpload(ctx, ticket.UploadID, "windows-1", limit, io.LimitReader(zeroUpload{}, limit)); err != nil {
		t.Fatal(err)
	}
	d, err := svc.OpenDownload(ctx, ticket.FileID)
	if err != nil {
		t.Fatal(err)
	}
	defer d.Release()
	if n, err := io.Copy(io.Discard, d.Reader); n != limit || err != nil {
		t.Fatalf("read %d bytes: %v", n, err)
	}
}

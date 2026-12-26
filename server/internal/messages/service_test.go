package messages

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"testing"
	"time"

	"transdot.local/transfer-assistant/server/internal/database"
)

func TestCursorUsesTheInstantAndStableIDAtASecondBoundary(t *testing.T) {
	db := testDatabase(t)
	service := NewService(db)
	ctx := WithViewer(context.Background(), "android-1")
	service.now = func() time.Time { return time.Date(2026, 8, 12, 12, 0, 0, 0, time.UTC) }
	for i := 0; i < 6; i++ {
		if _, err := service.CreateText(ctx, "android-1", "same time"); err != nil {
			t.Fatal(err)
		}
	}
	page, err := service.List(ctx, "", 6)
	if err != nil || len(page.Messages) != 6 {
		t.Fatal(err)
	}
	for _, stamp := range []string{"2026-08-12T12:00:00Z", "2026-08-12T20:00:00+08:00"} {
		cursor := base64.RawURLEncoding.EncodeToString([]byte(fmt.Sprintf(
			`{"created_at":%q,"id":%q}`, stamp, page.Messages[3].ID)))
		older, err := service.List(ctx, cursor, 6)
		if err != nil || len(older.Messages) != 3 || older.Messages[2].ID != page.Messages[2].ID {
			t.Fatalf("cursor %s repeated or lost a row: %d results, %v", stamp, len(older.Messages), err)
		}
	}
}

func TestTextTimelineUsesStableCursor(t *testing.T) {
	db := testDatabase(t)
	service := NewService(db)
	setIncrementingClock(service)
	ctx := context.Background()

	for index := 0; index < 55; index++ {
		if _, err := service.CreateText(ctx, "android-1", fmt.Sprintf("message %02d", index)); err != nil {
			t.Fatalf("CreateText(%d) error = %v", index, err)
		}
	}

	first, err := service.List(ctx, "", 50)
	if err != nil {
		t.Fatalf("List() error = %v", err)
	}
	if len(first.Messages) != 50 || first.NextBefore == "" {
		t.Fatalf("first page = %d messages, cursor %q; want 50 and cursor", len(first.Messages), first.NextBefore)
	}
	if got := *first.Messages[0].TextContent; got != "message 05" {
		t.Fatalf("first page oldest = %q, want message 05", got)
	}

	second, err := service.List(ctx, first.NextBefore, 50)
	if err != nil {
		t.Fatalf("List(second) error = %v", err)
	}
	if len(second.Messages) != 5 || second.NextBefore != "" {
		t.Fatalf("second page = %d messages, cursor %q; want 5 and no cursor", len(second.Messages), second.NextBefore)
	}
	if got := *second.Messages[0].TextContent; got != "message 00" {
		t.Fatalf("second page oldest = %q, want message 00", got)
	}
}

func TestSearchDeleteAndContext(t *testing.T) {
	db := testDatabase(t)
	service := NewService(db)
	setIncrementingClock(service)
	ctx := context.Background()
	created := make([]Message, 0, 45)

	for index := 0; index < 45; index++ {
		content := fmt.Sprintf("ordinary note %02d", index)
		if index == 22 {
			content = "important project milestone"
		}
		message, err := service.CreateText(ctx, "android-1", content)
		if err != nil {
			t.Fatalf("CreateText(%d) error = %v", index, err)
		}
		created = append(created, message)
	}

	results, err := service.Search(ctx, "important project")
	if err != nil || len(results) != 1 || results[0].ID != created[22].ID {
		t.Fatalf("Search() = %+v, %v; want target message", results, err)
	}
	messageContext, err := service.Context(ctx, created[22].ID)
	if err != nil {
		t.Fatalf("Context() error = %v", err)
	}
	if len(messageContext.Messages) != 41 || messageContext.Messages[20].ID != created[22].ID {
		t.Fatalf("context size/target = %d/%s; want 41/target at index 20", len(messageContext.Messages), messageContext.Messages[20].ID)
	}

	if err := service.Delete(ctx, created[22].ID); err != nil {
		t.Fatalf("Delete() error = %v", err)
	}
	results, err = service.Search(ctx, "important")
	if err != nil || len(results) != 0 {
		t.Fatalf("Search() after delete = %+v, %v; want no ghost result", results, err)
	}
	if _, err := service.Context(ctx, created[22].ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Context(deleted) error = %v, want not found", err)
	}
}

func TestSearchHanFragmentsAndPrefixOrdering(t *testing.T) {
	db := testDatabase(t)
	s := NewService(db)
	setIncrementingClock(s)
	ctx := context.Background()
	create := func(text string) Message {
		t.Helper()
		message, err := s.CreateText(ctx, "android-1", text)
		if err != nil {
			t.Fatal(err)
		}
		return message
	}
	prefix := create("出差记录")
	older := create("台北出差报销单 Project")
	if _, err := db.Exec(`INSERT INTO devices(id,device_type,token_hash) VALUES('limited','windows_browser',zeroblob(32))`); err != nil {
		t.Fatal(err)
	}
	limited := WithViewer(ctx, "limited")
	newer := create("上海出差报销单 Project")
	check := func(viewer context.Context, query string, want ...Message) {
		t.Helper()
		got, err := s.Search(viewer, query)
		if err != nil || len(got) != len(want) {
			t.Fatalf("Search(%q) returned %d results, %v, want %d", query, len(got), err, len(want))
		}
		for i := range want {
			if got[i].ID != want[i].ID {
				t.Fatalf("Search(%q)[%d] = %s, want %s", query, i, got[i].ID, want[i].ID)
			}
		}
	}
	check(ctx, "出差", prefix, newer, older)
	check(ctx, "销", newer, older)
	check(ctx, "出差，报销 PROJ", newer, older)
	check(ctx, "出差 oject")
	check(ctx, "oject")
	check(ctx, "Proj", newer, older)
	check(limited, "出差", newer)
	if _, err := s.Edit(ctx, newer.ID, "本地报销", 0); err != nil {
		t.Fatal(err)
	}
	check(limited, "出差")
	if err := s.Delete(ctx, older.ID); err != nil {
		t.Fatal(err)
	}
	check(ctx, "出差", prefix)
}

func TestSearchHanFilenameFragments(t *testing.T) {
	db := testDatabase(t)
	_, err := db.Exec(`
		INSERT INTO upload_batches(id,source_device_id,status,item_count,total_bytes,reserved_bytes,created_at,expires_at)
		VALUES('batch','android-1','completed',1,0,0,'2026-08-12T12:00:00Z','2026-09-12T12:00:00Z');
		INSERT INTO messages(id,type,batch_id,source_device_id,created_at)
		VALUES('message','file','batch','android-1','2026-08-12T12:00:00Z');
		INSERT INTO files(id,upload_id,message_id,batch_id,source_device_id,kind,original_filename,mime_type,size_bytes,status,created_at)
		VALUES('file','upload','message','batch','android-1','file','台北出差报销单.pdf','application/pdf',0,'available','2026-08-12T12:00:00Z');
		INSERT INTO message_search_fts(message_id,text_content,original_filename)
		SELECT message_id,'',original_filename FROM files;
	`)
	if err != nil {
		t.Fatal(err)
	}
	s := NewService(db)
	for _, query := range []string{"出差", "报销", "出差.pdf"} {
		got, err := s.Search(context.Background(), query)
		if err != nil || len(got) != 1 || got[0].File == nil || got[0].File.OriginalFilename != "台北出差报销单.pdf" {
			t.Fatalf("Search(%q) = %+v, %v", query, got, err)
		}
	}
}

func TestVisibleHanResultsAreRankedBeforeTheFiftyRowCutoff(t *testing.T) {
	db := testDatabase(t)
	service := NewService(db)
	setIncrementingClock(service)
	ctx := context.Background()
	prefix, err := service.CreateText(ctx, "android-1", "纪要存档")
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 80; i++ {
		if _, err = service.CreateText(ctx, "android-1", fmt.Sprintf("每周例会纪要 %d", i)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Exec(`INSERT INTO devices(id,device_type,token_hash) VALUES('browser','windows_browser',zeroblob(32))`); err != nil {
		t.Fatal(err)
	}
	newest, err := service.CreateText(ctx, "android-1", "项目纪要")
	if err != nil {
		t.Fatal(err)
	}
	page, err := service.Search(WithViewer(ctx, "android-1"), "纪要")
	if err != nil || len(page) != 50 || page[0].ID != prefix.ID || page[1].ID != newest.ID || *page[49].TextContent != "每周例会纪要 32" {
		t.Fatalf("unexpected order or count: %v (%d)", err, len(page))
	}
	visible, err := service.Search(WithViewer(ctx, "browser"), "纪要")
	if err != nil || len(visible) != 1 || visible[0].ID != newest.ID {
		t.Fatalf("unexpected visibility: %v (%d)", err, len(visible))
	}
}

func TestHanSearchReachesOlderVisibleMatchesWhenRecentResultsAreSparse(t *testing.T) {
	db := testDatabase(t)
	service := NewService(db)
	setIncrementingClock(service)
	ctx := WithViewer(context.Background(), "android-1")
	oldest, err := service.CreateText(ctx, "android-1", "项目归档纪要")
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<10020)
		INSERT INTO messages (id, type, source_device_id, text_content, created_at)
		SELECT printf('filler-%06d', n), 'text', 'android-1', '新消息',
		       strftime('%Y-%m-%dT%H:%M:%S.000000000Z', 1800000000+n,'unixepoch') FROM ids`)
	if err != nil {
		t.Fatal(err)
	}
	service.now = func() time.Time { return time.Unix(1900000000, 0) }
	recent, err := service.CreateText(ctx, "android-1", "季度归档纪要")
	if err != nil {
		t.Fatal(err)
	}
	got, err := service.Search(ctx, "归档 纪要")
	if err != nil || len(got) != 2 || got[0].ID != recent.ID || got[1].ID != oldest.ID {
		t.Fatalf("old or recent result lost, or repeated: %d, %v", len(got), err)
	}
}

func TestTextValidation(t *testing.T) {
	service := NewService(testDatabase(t))
	ctx := context.Background()

	if _, err := service.CreateText(ctx, "android-1", "   \n"); !errors.Is(err, ErrEmptyText) {
		t.Fatalf("empty CreateText() error = %v", err)
	}
	tooLarge := make([]byte, MaximumTextLen+1)
	for index := range tooLarge {
		tooLarge[index] = 'a'
	}
	if _, err := service.CreateText(ctx, "android-1", string(tooLarge)); !errors.Is(err, ErrTextTooLarge) {
		t.Fatalf("large CreateText() error = %v", err)
	}
	if _, err := service.List(ctx, "not-a-cursor", 50); !errors.Is(err, ErrInvalidCursor) {
		t.Fatalf("invalid List() error = %v", err)
	}
	if _, err := service.Search(ctx, `*** ""`); !errors.Is(err, ErrInvalidSearch) {
		t.Fatalf("punctuation-only Search() error = %v", err)
	}
}

func TestTimelineUsesCurrentSourceDeviceName(t *testing.T) {
	db := testDatabase(t)
	service := NewService(db)
	ctx := context.Background()
	created, err := service.CreateText(ctx, "android-1", "hello")
	if err != nil {
		t.Fatal(err)
	}
	if created.SourceDeviceName != "Android Master" {
		t.Fatalf("created source name = %q", created.SourceDeviceName)
	}
	if _, err := db.Exec(`UPDATE devices SET display_name = 'Phone' WHERE id = 'android-1'`); err != nil {
		t.Fatal(err)
	}
	page, err := service.List(ctx, "", 50)
	if err != nil || len(page.Messages) != 1 || page.Messages[0].SourceDeviceName != "Phone" {
		t.Fatalf("timeline = %+v, %v", page.Messages, err)
	}
}

func testDatabase(t *testing.T) *sql.DB {
	t.Helper()
	db, err := database.Open(t.TempDir())
	if err != nil {
		t.Fatalf("database.Open() error = %v", err)
	}
	t.Cleanup(func() { db.Close() })
	tokenHash := sha256.Sum256([]byte("android-token"))
	if _, err := db.Exec(`
		INSERT INTO devices (id, device_type, token_hash, display_name)
		VALUES ('android-1', 'android_master', ?, 'Android Master')
	`, tokenHash[:]); err != nil {
		t.Fatalf("insert test device: %v", err)
	}
	return db
}

func setIncrementingClock(service *Service) {
	now := time.Date(2026, 8, 12, 12, 0, 0, 0, time.UTC)
	service.now = func() time.Time {
		result := now
		now = now.Add(time.Millisecond)
		return result
	}
}

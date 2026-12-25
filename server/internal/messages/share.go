package messages

import (
	"context"
	"fmt"
)

// A grant changes visibility only. The original timeline and history boundary
// remain intact. Invalid selections roll back together.
func (s *Service) ShareHistory(ctx context.Context, target string, ids []string) ([]string, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, `DELETE FROM shared_history WHERE device_id NOT IN (SELECT id FROM active_devices)`); err != nil {
		return nil, err
	}
	var boundary int64
	if err = tx.QueryRowContext(ctx, `SELECT history_boundary FROM active_devices WHERE id=? AND device_type='windows_browser' AND authorization_mode='temporary'`, target).Scan(&boundary); err != nil {
		return nil, ErrNotFound
	}
	var added []string
	for _, id := range ids {
		var seq int64
		if err = tx.QueryRowContext(ctx, `SELECT mo.sequence FROM messages m JOIN message_order mo ON mo.message_id=m.id WHERE m.id=? AND m.deleted_at IS NULL`, id).Scan(&seq); err != nil {
			return nil, ErrNotFound
		}
		if seq > boundary {
			continue
		}
		result, err := tx.ExecContext(ctx, `INSERT INTO shared_history(device_id,sequence) VALUES(?,?) ON CONFLICT DO NOTHING`, target, seq)
		if err != nil {
			return nil, err
		}
		if n, _ := result.RowsAffected(); n == 1 {
			added = append(added, id)
		}
	}
	return added, tx.Commit()
}

func sharedColumn(ctx context.Context) string {
	id, _ := ctx.Value(viewerKey{}).(string)
	if id == "" {
		return "0"
	}
	return fmt.Sprintf(`EXISTS (SELECT 1 FROM shared_history sh JOIN message_order mo ON mo.sequence=sh.sequence WHERE mo.message_id=m.id AND sh.device_id=CAST(X'%x' AS TEXT))`, []byte(id))
}

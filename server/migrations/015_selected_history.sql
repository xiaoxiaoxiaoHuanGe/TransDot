-- Immutable message_order numbers are never reused. Retain the number after
-- deletion long enough to deliver the deletion event, without retaining text.
CREATE TABLE shared_history (
    device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    sequence INTEGER NOT NULL,
    PRIMARY KEY(device_id, sequence)
) WITHOUT ROWID;
CREATE TRIGGER remove_history_grants AFTER UPDATE OF revoked_at ON devices
WHEN NEW.revoked_at IS NOT NULL BEGIN
    DELETE FROM shared_history WHERE device_id=NEW.id;
END;

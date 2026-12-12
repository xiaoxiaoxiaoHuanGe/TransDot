-- NULL identifies an approval from a legacy phone. It keeps the previous history policy.
ALTER TABLE pairing_sessions ADD COLUMN authorization_mode TEXT
    CHECK (authorization_mode IN ('temporary', 'trusted'));

ALTER TABLE devices ADD COLUMN authorization_mode TEXT NOT NULL DEFAULT 'trusted'
    CHECK (authorization_mode IN ('temporary', 'trusted'));

-- UTC Unix milliseconds. Expired rows stay available as sources of older messages.
ALTER TABLE devices ADD COLUMN authorization_expires_at INTEGER
    CHECK ((authorization_mode = 'trusted' AND authorization_expires_at IS NULL)
        OR (device_type = 'windows_browser' AND authorization_mode = 'temporary'
            AND authorization_expires_at IS NOT NULL AND history_allowed = 0));

CREATE VIEW active_devices AS
    SELECT * FROM devices
    WHERE revoked_at IS NULL
      AND (authorization_expires_at IS NULL
           OR authorization_expires_at > round(unixepoch('subsec') * 1000));

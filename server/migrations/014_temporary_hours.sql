-- The phone approves a session before the browser collects its credential.
-- Persist this decision independently of the short QR code lifetime.
ALTER TABLE pairing_sessions ADD COLUMN temporary_hours INTEGER
    CHECK (temporary_hours IS NULL OR
           (authorization_mode IS 'temporary' AND temporary_hours IN (1, 2, 3)));

-- An approval issued by an older server always granted exactly one hour.
UPDATE pairing_sessions SET temporary_hours = 1 WHERE authorization_mode = 'temporary';

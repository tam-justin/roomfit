-- Columns the API needs on top of 001.

-- The upload form expires (1 h) before the reservation does (form + grace); a refresh issues a new form.
ALTER TABLE upload_reservations ADD COLUMN content_type text NOT NULL DEFAULT 'video/quicktime';
ALTER TABLE upload_reservations ADD COLUMN form_expires_at timestamptz;
UPDATE upload_reservations SET form_expires_at = expires_at WHERE form_expires_at IS NULL;
ALTER TABLE upload_reservations ALTER COLUMN form_expires_at SET NOT NULL;
CREATE INDEX upload_reservations_open_idx ON upload_reservations (expires_at) WHERE state = 'open';

-- Undo creates a new version that copies an older one; this records which, so repeated undo keeps going back.
ALTER TABLE layout_versions ADD COLUMN restored_from integer;

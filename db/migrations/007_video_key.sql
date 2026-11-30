-- The browser uploads the video straight to its final key (rooms/{roomId}/video.<ext>) and the scan reads it there:
-- no staging copy, no pinned copy, no staging cleanup. Videos are kept until the room is deleted.
ALTER TABLE upload_reservations RENAME COLUMN staging_key TO video_key;
ALTER TABLE upload_reservations DROP COLUMN pinned_key;
DROP INDEX IF EXISTS upload_reservations_consumed_staging_idx;
ALTER TABLE upload_reservations DROP COLUMN staging_cleaned_at;

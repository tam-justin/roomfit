-- A scan's video is its room's consumed upload (upload_reservations.video_key); the copy in scans was a duplicate.
-- Imported scans have no reservation and so no video.
ALTER TABLE scans DROP COLUMN pinned_video_key;
-- The attempt query joins a room's consumed reservation: at most one per room, and the join's index.
CREATE UNIQUE INDEX upload_reservations_consumed_room_idx ON upload_reservations (room_id) WHERE state = 'consumed';

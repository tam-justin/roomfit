-- POST /rooms/{id}/fit is rate limited like chat and product.
ALTER TABLE rate_counters DROP CONSTRAINT rate_counters_bucket_check;
ALTER TABLE rate_counters ADD CONSTRAINT rate_counters_bucket_check CHECK (bucket IN ('chat', 'product', 'fit'));

-- The sweeper deletes a consumed reservation's staging object once (the video is pinned by then).
ALTER TABLE upload_reservations ADD COLUMN staging_cleaned_at timestamptz;
CREATE INDEX upload_reservations_consumed_staging_idx ON upload_reservations (created_at)
  WHERE state = 'consumed' AND staging_cleaned_at IS NULL;

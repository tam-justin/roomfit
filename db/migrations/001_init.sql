-- Roomfit initial schema. Applied in filename order by the API's migrate script.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE users (
  id          text PRIMARY KEY,               -- Cognito sub (or dev-login sub locally)
  email       text NOT NULL,
  is_admin    boolean NOT NULL DEFAULT false,
  units       text NOT NULL DEFAULT 'ft' CHECK (units IN ('ft', 'cm')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE rooms (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name           text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  status         text NOT NULL CHECK (status IN ('uploading', 'scanning', 'ready', 'needs_review', 'failed')),
  scale_label    text CHECK (scale_label IN ('measured', 'approximate')),
  share_code     text UNIQUE,
  share_enabled  boolean NOT NULL DEFAULT false,
  thumbnail_key  text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rooms_user_idx ON rooms (user_id, created_at DESC);

CREATE TABLE upload_reservations (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id          uuid NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id          text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  idempotency_key  text NOT NULL,
  request_hash     text NOT NULL,
  staging_key      text NOT NULL,
  pinned_key       text,
  expires_at       timestamptz NOT NULL,
  state            text NOT NULL CHECK (state IN ('open', 'consumed', 'expired')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key)
);

CREATE TABLE scans (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id             uuid NOT NULL UNIQUE REFERENCES rooms(id) ON DELETE CASCADE,
  pinned_video_key    text NOT NULL,
  current_attempt_id  uuid,
  raw_result_key      text,
  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE scan_attempts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scan_id          uuid NOT NULL REFERENCES scans(id) ON DELETE CASCADE,
  idempotency_key  text NOT NULL,
  paid             boolean NOT NULL DEFAULT true,  -- false for save-only recovery
  workflow_ref     text,                           -- Step Functions execution ARN on AWS; local runner id locally
  worker_job_id    text,                           -- Modal function call id
  state            text NOT NULL CHECK (state IN ('queued', 'running', 'saving', 'succeeded', 'failed', 'cancelled')),
  mode             text NOT NULL DEFAULT 'rerun' CHECK (mode IN ('rerun', 'save_only')),
  step             text NOT NULL DEFAULT 'frames',
  result_key       text,
  error            jsonb,
  review_skipped   boolean NOT NULL DEFAULT false,
  cost_usd         numeric(8, 4),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (scan_id, idempotency_key)
);
ALTER TABLE scans
  ADD CONSTRAINT scans_current_attempt_fk FOREIGN KEY (current_attempt_id) REFERENCES scan_attempts(id) ON DELETE SET NULL;
CREATE INDEX scan_attempts_worker_job_idx ON scan_attempts (worker_job_id) WHERE worker_job_id IS NOT NULL;
CREATE INDEX scan_attempts_active_idx ON scan_attempts (state) WHERE state IN ('queued', 'running', 'saving');
-- At most one active attempt per scan.
CREATE UNIQUE INDEX scan_attempts_one_active ON scan_attempts (scan_id)
  WHERE state IN ('queued', 'running', 'saving');

CREATE TABLE layout_versions (
  id           bigserial PRIMARY KEY,
  room_id      uuid NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  version      integer NOT NULL CHECK (version >= 1),
  layout_json  jsonb NOT NULL,
  source       text NOT NULL CHECK (source IN ('scan', 'user', 'chat', 'undo')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (room_id, version)
);

CREATE TABLE chat_messages (
  id            bigserial PRIMARY KEY,
  room_id       uuid NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  role          text NOT NULL CHECK (role IN ('user', 'assistant')),
  text          text NOT NULL,
  command_json  jsonb,
  result        text CHECK (result IN ('applied', 'refused', 'clarify', 'preview', 'answer', 'error')),
  provider      text,
  -- Layout version the command was planned against; a preview's confirm must still match it (else 409).
  base_version  integer,
  -- Layout version created when the command was applied.
  applied_version integer,
  -- For previews: the proposed layout awaiting confirmation.
  proposed_layout jsonb,
  confirmed     boolean,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chat_messages_room_idx ON chat_messages (room_id, id);

-- Paid scan attempts per user per UTC day. Limit: 3 for users, ADMIN_SCAN_ALLOWANCE for admins (bounded).
-- A paid attempt is refunded only when the worker rejects the video before GPU work (invalid_video).
-- Save-only recovery attempts never count.
CREATE TABLE scan_quota (
  user_id  text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day      date NOT NULL,
  count    integer NOT NULL DEFAULT 0 CHECK (count >= 0),
  PRIMARY KEY (user_id, day)
);

-- Account-wide daily cap on paid scans (one row per UTC day), reserved in the same transaction.
CREATE TABLE global_scan_quota (
  day    date PRIMARY KEY,
  count  integer NOT NULL DEFAULT 0 CHECK (count >= 0)
);

-- Fixed-window per-user rate limits for paid AI routes (chat, product links).
CREATE TABLE rate_counters (
  user_id       text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bucket        text NOT NULL CHECK (bucket IN ('chat', 'product')),
  window_start  timestamptz NOT NULL,
  count         integer NOT NULL DEFAULT 0 CHECK (count >= 0),
  PRIMARY KEY (user_id, bucket, window_start)
);

-- Room cap (5 per user) is enforced by locking the users row (SELECT ... FOR UPDATE) and counting rooms
-- in the same transaction as the insert. An expired, unconsumed reservation deletes its 'uploading' room,
-- which frees the slot.

-- Failure switches are NOT stored here: they live in storage (config/failures.json),
-- so the "database unreachable" drill can be switched on and off while the DB is "down".
